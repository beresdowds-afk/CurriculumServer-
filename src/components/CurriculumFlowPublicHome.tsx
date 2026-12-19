import React, { useState } from 'react';
import {
  GraduationCap,
  BookOpen,
  FileText,
  CreditCard,
  ArrowRight,
  ShieldCheck,
  Sparkles,
  ScanFace,
  Laptop,
  KeyRound,
  School,
  Award,
  ExternalLink,
  ChevronDown,
  ChevronUp,
  Building2,
  Users,
  Bus,
  MessageSquare,
  BarChart3,
  Layers,
  CheckCircle2,
  Lock,
  Library,
  BedDouble,
  ClipboardCheck
} from 'lucide-react';
import type { SchoolInstitutionalIdentity } from '../../packages/shared-types/src/apiContracts';
import { UserRole } from '../types';
import { unifiedApiClient } from '../services/unifiedApiClient';
import { LandingFooter } from './LandingFooter';
import { homepageClient } from '../services/homepageClient';
import { CANONICAL_LANDING_URLS } from '../services/domainRouter';
import type { LandingFooterConfig } from '../types/homepageEngine';

interface CurriculumFlowPublicHomeProps {
  onEnterSchoolWorkspace: () => void;
  onAuthenticatedSchool?: (school: SchoolInstitutionalIdentity) => void;
  onOpenSchoolSignIn?: (tenantId?: string) => void;
  onSelectRoleLogin?: (role: UserRole) => void;
  onOpenWorkspaceTab?: (tab: string) => void;
  onOpenUniversalOnboarding?: () => void;
  onSwitchToServer: () => void;
  onOpenFlowAdminConsole?: () => void;
  initialFooter?: LandingFooterConfig;
}

type DemoPillarKey =
  | 'academics'
  | 'administration'
  | 'finance'
  | 'operations'
  | 'communications'
  | 'intelligence';

interface DemoPillarSpec {
  id: DemoPillarKey;
  label: string;
  canonicalModules: string;
  readinessLabel: string;
  summary: string;
  workflowSteps: string[];
  sampleSnapshot: Array<{ label: string; value: string }>;
  disclosure?: string;
}

const ISOLATED_DEMO_PILLARS: readonly DemoPillarSpec[] = [
  {
    id: 'academics',
    label: 'Academic Management',
    canonicalModules: 'F5 Curriculum Intelligence · F6 Lesson Planning · F7 Question Bank · F8 Secure CBT · F9 Adaptive Remedial · F10 Academic Records',
    readinessLabel: 'Core Modules Implemented',
    summary:
      'Coordinates NERDC 2026 syllabi, HOD lesson approval chains, teacher-scoped question banks, continuous assessment, lockdown CBT delivery, remedial diagnostics, and terminal broadsheets.',
    workflowSteps: [
      'Teachers select gazetted NERDC subject objectives and submit weekly lesson notes for HOD approval.',
      'Continuous assessment scores and CBT exam items feed directly into verified terminal broadsheets.',
      'Topic-level deficiencies trigger targeted remedial assignments aligned with exam standards.'
    ],
    sampleSnapshot: [
      { label: 'Curriculum Standard', value: 'NERDC 2026 Basic & Senior Secondary' },
      { label: 'Assessment Pipeline', value: 'CA + Examination Broadsheets + Transcripts' },
      { label: 'Demo Scope', value: 'Isolated Sample Preview (Zero Live School Data)' }
    ],
    disclosure:
      'AI-assisted lesson/question generation requires Vertex AI / AI Gateway credentials; managed OS CBT kiosk profiles require institutional device enrolment.'
  },
  {
    id: 'administration',
    label: 'Institutional Administration',
    canonicalModules: 'F0 SIRAT School IAM · F1 School Administration · F2 Student & Guardian Management · F3 CF-HR',
    readinessLabel: 'Core Modules Implemented',
    summary:
      'Manages institutional academic sessions, class arms, departments, admissions and enrolment, student lifecycle records, staff directories, HR workflows, and role-based governance approvals.',
    workflowSteps: [
      'Provisioned school instances establish isolated SIRAT authentication and school-scoped RBAC roles.',
      'Admissions, student enrolment, class placement, and inter-school transfer boundaries stay tenant-local.',
      'Staff profiles, designations, and HR approvals operate under Principal and Proprietor oversight.'
    ],
    sampleSnapshot: [
      { label: 'Identity Foundation', value: 'SIRAT (F0) — Tenant-Local Auth & RBAC' },
      { label: 'Data Isolation', value: 'PostgreSQL Forced Row-Level Security' },
      { label: 'Governance Model', value: 'Maker-Checker Institutional Approvals' }
    ]
  },
  {
    id: 'finance',
    label: 'Finance & Bursary',
    canonicalModules: 'F11 School Finance & Bursary Management',
    readinessLabel: 'Fee Policies & Accounting Implemented · Live PSP Settlement Gated',
    summary:
      'Structures immutable school fee policy versions, Principal proposals, Proprietor settlement account approvals, bursary accounting ledgers, and financial oversight reports.',
    workflowSteps: [
      'Bursars draft term fee policies that require Principal approval before becoming effective.',
      'Proprietor governance verifies school settlement bank accounts before payout routing is authorised.',
      'All fee adjustments and financial entries are written to immutable audit records.'
    ],
    sampleSnapshot: [
      { label: 'Fee Governance', value: 'Versioned Policies & Supersession History' },
      { label: 'Payment Connectivity', value: 'Paystack / OPay / Flutterwave Adapters' },
      { label: 'Live Settlement Status', value: 'Provider-Credential & Activation Gated' }
    ],
    disclosure:
      'Live payment execution remains fail-closed by default until institutional settlement accounts are verified and live PSP credentials are configured.'
  },
  {
    id: 'operations',
    label: 'Campus Operations',
    canonicalModules: 'F4 Attendance · F14 Gate Security & Guardian Pickup · F15 Campus Logistics',
    readinessLabel: 'Logistics & Gate Security Implemented · Biometric Hardware & GPS Gated',
    summary:
      'Connects daily student attendance, verified guardian pickup security, digital library catalogues, boarding hostel and exeat management, and school transport route manifests.',
    workflowSteps: [
      'Campus Logistics sub-capabilities (Digital Library, Boarding & Hostel, School Transport) are independently enabled per school.',
      'Gate Security verifies authorised guardians and maintains auditable pickup logs.',
      'Daily attendance integrates with teacher registers and parent notifications.'
    ],
    sampleSnapshot: [
      { label: 'Campus Logistics', value: 'Digital Library · Boarding · School Transport' },
      { label: 'Biometric / RFID Devices', value: 'Implemented — Hardware Readiness Gated' },
      { label: 'Live Vehicle GPS Telemetry', value: 'Planned / Readiness-Gated (Deferred)' }
    ],
    disclosure:
      'Biometric/RFID hardware device ingestion is currently readiness-gated pending campus hardware provisioning; live GPS vehicle telemetry is planned/deferred.'
  },
  {
    id: 'communications',
    label: 'Communications & Engagement',
    canonicalModules: 'F12 Parent & Guardian Engagement · F13 School Communications (CMAG)',
    readinessLabel: 'Portal & Messaging Engine Implemented · SMS/WhatsApp Provider-Configured',
    summary:
      'Links school administrators, teachers, students, and verified parents with ward-isolated portals, institutional announcements, and central SMS/WhatsApp messaging delivery.',
    workflowSteps: [
      'Parents view only their verified wards’ attendance, academic progress, and fee schedules.',
      'Schools dispatch targeted notices and OTP challenges through the Central Messaging Gateway (CMAG) without handling raw provider API keys.',
      'Role-scoped dashboards tailor views for Principals, Teachers, Bursars, Parents, and Students.'
    ],
    sampleSnapshot: [
      { label: 'Parent Isolation', value: 'Strict Verified Parent-to-Ward Scoping' },
      { label: 'Broadcast Channels', value: 'In-App Notices · SMS & WhatsApp via CMAG' },
      { label: 'Provider Custody', value: 'Central Platform Credentials (Zero School Keys)' }
    ],
    disclosure:
      'Live external SMS and WhatsApp dispatch requires configured CMAG provider credentials in the runtime environment.'
  },
  {
    id: 'intelligence',
    label: 'Institutional Intelligence & Oversight',
    canonicalModules: 'Command Center · School Intelligence Layer (SIL) · Academic Analytics · Quality Assurance',
    readinessLabel: 'Analytics & Audit Implemented · AI Insights Provider-Configured',
    summary:
      'Equips proprietors, principals, and academic directors with management dashboards, cohort performance analytics, quality assurance reviews, and cryptographically signed audit trails.',
    workflowSteps: [
      'Command Center aggregates real-time operational readiness across enabled school modules.',
      'Academic Analytics tracks subject performance, syllabus coverage, and remediation outcomes.',
      'Tamper-evident audit trails log every grade change, membership action, and financial approval.'
    ],
    sampleSnapshot: [
      { label: 'Executive Oversight', value: 'Principal & Proprietor Management Dashboards' },
      { label: 'Compliance Posture', value: 'NDPR & FERPA Aligned Tenant Isolation' },
      { label: 'Auditability', value: 'Append-Only Action & Approval Ledger' }
    ]
  }
];

export const CurriculumFlowPublicHome: React.FC<CurriculumFlowPublicHomeProps> = ({
  onEnterSchoolWorkspace,
  onAuthenticatedSchool,
  onOpenSchoolSignIn,
  onOpenUniversalOnboarding,
  onSwitchToServer,
  initialFooter
}) => {
  const [loginTenantId, setLoginTenantId] = useState('');
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [loginLoading, setLoginLoading] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [activeFaq, setActiveFaq] = useState<number | null>(0);
  const [activeDemoPillar, setActiveDemoPillar] = useState<DemoPillarKey>('academics');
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

  const scrollToSection = (e: React.MouseEvent<HTMLAnchorElement | HTMLButtonElement>, sectionId: string) => {
    const el = typeof document !== 'undefined' ? document.getElementById(sectionId) : null;
    if (el) {
      e.preventDefault();
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      if (typeof window !== 'undefined') {
        window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#${sectionId}`);
      }
    }
  };

  const openSchoolSignInPortal = (prefillTenantId?: string) => {
    const cleanTenant = (prefillTenantId ?? loginTenantId).trim();
    if (onOpenSchoolSignIn) {
      onOpenSchoolSignIn(cleanTenant || undefined);
      return;
    }
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      url.searchParams.set('school_admin', 'login');
      if (cleanTenant) {
        url.searchParams.set('tenant', cleanTenant);
      }
      window.location.assign(url.toString());
    }
  };

  const handleStartOnboarding = () => {
    if (onOpenUniversalOnboarding) {
      onOpenUniversalOnboarding();
      return;
    }
    onSwitchToServer();
  };

  const handleInstitutionalLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoginError(null);

    const tenantId = loginTenantId.trim();
    const email = loginEmail.trim();
    const password = loginPassword;

    if (!tenantId) {
      setLoginError('Enter your School Tenant ID supplied during school provisioning.');
      return;
    }
    if (!email) {
      setLoginError('Enter your institutional email address.');
      return;
    }
    if (!password) {
      setLoginError('Your institutional password is required to sign in.');
      return;
    }

    setLoginLoading(true);
    try {
      const response = await unifiedApiClient.loginSchoolAdministrator(tenantId, email, password);
      if ('mfaRequired' in response && response.mfaRequired) {
        openSchoolSignInPortal(tenantId);
        return;
      }
      const verifiedSchool = await unifiedApiClient.getMySchool();
      setLoginPassword('');
      if (onAuthenticatedSchool) {
        onAuthenticatedSchool(verifiedSchool);
      } else {
        onEnterSchoolWorkspace();
      }
    } catch (err: unknown) {
      const errObj = (err ?? {}) as { error?: string; message?: string };
      setLoginError(
        errObj?.error ||
          (err instanceof Error ? err.message : errObj.message) ||
          'Authentication failed. Verify your School Tenant ID, email, and password.'
      );
    } finally {
      setLoginLoading(false);
    }
  };

  const selectedDemo =
    ISOLATED_DEMO_PILLARS.find(item => item.id === activeDemoPillar) || ISOLATED_DEMO_PILLARS[0];

  const faqItems = [
    {
      q: 'How is Curriculum Flow different from Curriculum Server and a school’s own portal?',
      a: 'Curriculum Server (curriculumserver.com.ng) is the corporate infrastructure, institutional onboarding, provisioning, and commercial governance control plane. Curriculum Flow (curriculumflow.com.ng) is the institutional ERP product website and secure school sign-in entry. Each provisioned school receives its own isolated school environment on a school-specific subdomain or verified custom domain with local SIRAT authentication and tenant-isolated PostgreSQL data.'
    },
    {
      q: 'How does Curriculum Flow support the statutory 2026 NERDC curriculum?',
      a: 'Curriculum Flow integrates the structured NERDC basic and senior secondary curriculum reference—covering themes, performance objectives, teacher and learner activities, teaching aids, and evaluation guides—directly into lesson planning, HOD approval workflows, and assessment preparation.'
    },
    {
      q: 'Can schools use Curriculum Flow during intermittent campus connectivity?',
      a: 'Yes. Curriculum Flow includes a persistent PWA synchronization layer (persistent_pwa_sync and hybrid_edge_synchronisation) designed to queue eligible operational mutations and synchronize them idempotently with PostgreSQL once connectivity stabilizes.'
    },
    {
      q: 'Which capabilities require additional infrastructure, hardware, or provider credentials?',
      a: 'Core academic, administrative, SIRAT IAM, assessment, records, fee policy, and logistics modules are implemented in the platform. Live SMS/WhatsApp dispatch requires CMAG provider credentials; AI curriculum/question assistance requires Vertex AI credentials; live payment gateway settlement (Paystack, OPay, Flutterwave) requires verified school settlement accounts and live payment activation; biometric/RFID device ingestion is currently readiness-gated for campus hardware; and live GPS vehicle tracking is planned/deferred.'
    },
    {
      q: 'How does a prospective school adopt and deploy Curriculum Flow?',
      a: 'Prospective schools start via "Onboard Your School" to complete institutional registration through Curriculum Server’s onboarding workflow. Submissions are durably recorded with idempotency and queued for mandatory human governance approval before provisioning, after which the designated school administrator receives a secure activation link to configure SIRAT access and take possession of the school workspace.'
    }
  ];

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 font-sans selection:bg-emerald-500 selection:text-white antialiased">
      {/* ------------------------------------------------------------- */}
      {/* 1. HEADER & PRIMARY NAVIGATION (3-ZONE CONTRACT)              */}
      {/* ------------------------------------------------------------- */}
      <header className="sticky top-0 z-50 bg-slate-950/95 backdrop-blur-xl border-b border-slate-800/80">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 h-16 flex items-center justify-between gap-6">
          {/* Zone 1: Clean Single-Line Wordmark */}
          <button
            type="button"
            onClick={() => typeof window !== 'undefined' && window.scrollTo({ top: 0, behavior: 'smooth' })}
            className="flex items-center gap-2.5 text-left cursor-pointer shrink-0 whitespace-nowrap"
          >
            <div className="w-8 h-8 rounded-lg bg-emerald-600 flex items-center justify-center shrink-0">
              <GraduationCap className="w-4 h-4 text-white" />
            </div>
            <span className="text-base font-bold tracking-tight text-white whitespace-nowrap">
              Curriculum Flow
            </span>
          </button>

          {/* Zone 2: Concise Single-Line Product Navigation */}
          <nav
            aria-label="Curriculum Flow primary navigation"
            className="hidden lg:flex items-center gap-6 text-sm font-medium text-slate-300"
          >
            <a
              href="#overview"
              onClick={e => scrollToSection(e, 'overview')}
              className="hover:text-white transition-colors whitespace-nowrap shrink-0"
            >
              Overview
            </a>
            <a
              href="#academics"
              onClick={e => scrollToSection(e, 'academics')}
              className="hover:text-white transition-colors whitespace-nowrap shrink-0"
            >
              Academics
            </a>
            <a
              href="#administration"
              onClick={e => scrollToSection(e, 'administration')}
              className="hover:text-white transition-colors whitespace-nowrap shrink-0"
            >
              Administration
            </a>
            <a
              href="#finance"
              onClick={e => scrollToSection(e, 'finance')}
              className="hover:text-white transition-colors whitespace-nowrap shrink-0"
            >
              Finance
            </a>
            <a
              href="#campus-operations"
              onClick={e => scrollToSection(e, 'campus-operations')}
              className="hover:text-white transition-colors whitespace-nowrap shrink-0"
            >
              Operations
            </a>
            <a
              href="#architecture"
              onClick={e => scrollToSection(e, 'architecture')}
              className="hover:text-white transition-colors whitespace-nowrap shrink-0"
            >
              Architecture
            </a>
            <a
              href="#faq"
              onClick={e => scrollToSection(e, 'faq')}
              className="hover:text-white transition-colors whitespace-nowrap shrink-0"
            >
              FAQ
            </a>
          </nav>

          {/* Zone 3: Corporate Switch, Institutional Sign-In & Primary Onboarding CTA */}
          <div className="flex items-center gap-3 shrink-0">
            <button
              type="button"
              onClick={onSwitchToServer}
              data-canonical-destination={CANONICAL_LANDING_URLS.SERVER}
              title={`Open Curriculum Server (${CANONICAL_LANDING_URLS.SERVER})`}
              className="hidden sm:inline-flex items-center gap-1.5 px-2.5 py-2 text-xs font-medium text-slate-300 hover:text-white transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <span>Curriculum Server</span>
              <ExternalLink className="w-3.5 h-3.5 text-slate-400" />
            </button>
            <button
              type="button"
              onClick={() => openSchoolSignInPortal()}
              className="px-3.5 py-2 text-xs font-semibold text-slate-200 hover:text-white border border-slate-700 hover:border-slate-500 rounded-lg transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              Institutional Sign In
            </button>
            <button
              type="button"
              onClick={handleStartOnboarding}
              className="px-4 py-2 text-xs font-bold bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              Onboard Your School
            </button>
          </div>
        </div>
      </header>

      {/* ------------------------------------------------------------- */}
      {/* 2. HERO SECTION & INSTITUTIONAL PORTAL ENTRY                  */}
      {/* ------------------------------------------------------------- */}
      <section className="relative pt-14 pb-20 lg:pt-20 lg:pb-24 border-b border-slate-800/80 overflow-hidden">
        <div className="absolute inset-0 bg-[radial-gradient(ellipse_75%_65%_at_50%_-15%,rgba(16,185,129,0.14),rgba(2,6,23,0))] pointer-events-none" />

        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 relative z-10">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-12 items-stretch">
            {/* Hero Product Narrative */}
            <div className="lg:col-span-7 flex flex-col justify-center space-y-6">
              <div className="flex flex-wrap items-center gap-2 text-xs font-medium text-emerald-400">
                <span>Institutional School ERP</span>
                <span aria-hidden="true" className="text-slate-600">·</span>
                <span>NERDC 2026 Aligned</span>
                <span aria-hidden="true" className="text-slate-600">·</span>
                <span>Tenant-Isolated Environments</span>
                <span aria-hidden="true" className="text-slate-600">·</span>
                <span>Powered by Curriculum Server</span>
              </div>

              <h1 className="text-4xl sm:text-5xl lg:text-[3.25rem] font-bold text-white tracking-tight leading-[1.1] text-balance">
                The Institutional ERP and Operating Environment for Modern Schools
              </h1>

              <p className="text-base sm:text-lg text-slate-300 leading-relaxed max-w-2xl">
                Curriculum Flow brings academic management, school administration, bursary governance,
                campus operations, stakeholder communications, and executive reporting into one
                integrated institutional platform—deployed into dedicated, tenant-isolated school
                environments by Curriculum Server.
              </p>

              {/* Three Separated Visitor Journeys */}
              <div className="pt-2 flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={handleStartOnboarding}
                  className="px-5 py-3 text-sm font-bold bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg transition-colors inline-flex items-center gap-2 cursor-pointer whitespace-nowrap"
                >
                  <School className="w-4 h-4" />
                  <span>Onboard Your School</span>
                  <ArrowRight className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={() => openSchoolSignInPortal()}
                  className="px-5 py-3 text-sm font-semibold bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-100 rounded-lg transition-colors inline-flex items-center gap-2 cursor-pointer whitespace-nowrap"
                >
                  <KeyRound className="w-4 h-4 text-emerald-400" />
                  <span>School Portal</span>
                </button>
                <button
                  type="button"
                  onClick={e => scrollToSection(e, 'demo')}
                  className="px-4 py-3 text-sm font-medium text-slate-300 hover:text-white underline underline-offset-4 transition-colors cursor-pointer whitespace-nowrap"
                >
                  Explore Product Demonstration
                </button>
              </div>

              {/* Grounded Product Scope Strip (No Fabricated Metrics) */}
              <div className="pt-6 border-t border-slate-800/80 grid grid-cols-1 sm:grid-cols-3 gap-6 text-xs text-slate-400">
                <div>
                  <p className="text-lg font-bold text-white tabular-nums">F0 – F15</p>
                  <p className="mt-1">Canonical School Feature Architecture</p>
                </div>
                <div>
                  <p className="text-lg font-bold text-white tabular-nums">5 Suites</p>
                  <p className="mt-1">Admin, Teaching, Assessment, Finance &amp; Logistics</p>
                </div>
                <div>
                  <p className="text-lg font-bold text-white tabular-nums">Strict Isolation</p>
                  <p className="mt-1">SIRAT Local IAM + PostgreSQL Forced RLS</p>
                </div>
              </div>
            </div>

            {/* Existing School Representative Authentication Card */}
            <div id="portal-login" className="scroll-mt-24 lg:col-span-5 flex flex-col justify-center">
              <div className="bg-slate-900/90 border border-slate-800 rounded-xl p-6 space-y-5">
                <div className="flex items-start justify-between gap-3 pb-4 border-b border-slate-800">
                  <div>
                    <h2 className="text-base font-bold text-white">Staff and Student Access</h2>
                    <p className="text-xs text-slate-400 mt-0.5">
                      Sign in to your provisioned school instance using verified credentials.
                    </p>
                  </div>
                  <Lock className="w-4 h-4 text-emerald-400 shrink-0 mt-1" />
                </div>

                <form onSubmit={handleInstitutionalLogin} className="space-y-4">
                  <div>
                    <label htmlFor="cf-tenant-id" className="block text-xs font-semibold text-slate-300 mb-1.5">
                      School Tenant ID
                    </label>
                    <input
                      id="cf-tenant-id"
                      type="text"
                      required
                      autoComplete="off"
                      value={loginTenantId}
                      onChange={e => setLoginTenantId(e.target.value)}
                      placeholder="Supplied during school provisioning"
                      className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3.5 py-2.5 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500 transition-colors font-mono"
                    />
                  </div>

                  <div>
                    <label htmlFor="cf-login-email" className="block text-xs font-semibold text-slate-300 mb-1.5">
                      Institutional Email
                    </label>
                    <input
                      id="cf-login-email"
                      type="email"
                      required
                      autoComplete="username"
                      value={loginEmail}
                      onChange={e => setLoginEmail(e.target.value)}
                      placeholder="representative@yourschool.edu.ng"
                      className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3.5 py-2.5 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500 transition-colors"
                    />
                  </div>

                  <div>
                    <label htmlFor="cf-login-password" className="block text-xs font-semibold text-slate-300 mb-1.5">
                      Password
                    </label>
                    <input
                      id="cf-login-password"
                      type="password"
                      required
                      autoComplete="current-password"
                      value={loginPassword}
                      onChange={e => setLoginPassword(e.target.value)}
                      placeholder="Enter institutional password"
                      className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3.5 py-2.5 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500 transition-colors"
                    />
                  </div>

                  <button
                    type="submit"
                    disabled={loginLoading}
                    className="w-full py-2.5 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white font-semibold text-sm rounded-lg transition-colors flex items-center justify-center gap-2 cursor-pointer"
                  >
                    {loginLoading ? (
                      <span>Verifying School Session...</span>
                    ) : (
                      <>
                        <span>Sign In to Provisioned School</span>
                        <ArrowRight className="w-4 h-4" />
                      </>
                    )}
                  </button>

                  {loginError && (
                    <div
                      role="alert"
                      className="p-3 bg-rose-950/50 border border-rose-800/70 rounded-lg text-xs text-rose-200"
                    >
                      {loginError}
                    </div>
                  )}

                  <div className="pt-3 border-t border-slate-800 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400">
                    <span>Activating an account or using Google SSO / OTP / MFA?</span>
                    <button
                      type="button"
                      onClick={() => openSchoolSignInPortal()}
                      className="font-semibold text-emerald-400 hover:text-emerald-300 underline underline-offset-2 cursor-pointer whitespace-nowrap"
                    >
                      Open School Access Portal
                    </button>
                  </div>

                  <p className="text-[11px] text-slate-400 leading-relaxed">
                    School identity, roles, and enabled modules are resolved strictly by the backend
                    via verified session authentication. Unauthenticated visitors cannot enter any
                    live school workspace.
                  </p>
                </form>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* ------------------------------------------------------------- */}
      {/* 3. INSTITUTIONAL ERP OVERVIEW & ISOLATED PRODUCT DEMO         */}
      {/* ------------------------------------------------------------- */}
      <section id="overview" className="scroll-mt-20 py-20 border-b border-slate-800/80 bg-[#070B12]">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 space-y-12">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-end">
            <div className="lg:col-span-8 space-y-3">
              <p className="text-xs font-semibold text-emerald-400">01. Institutional ERP Overview</p>
              <h2 className="text-3xl sm:text-4xl font-bold text-white tracking-tight text-balance">
                One Integrated School Operating Ecosystem — Not Disconnected Tools
              </h2>
              <p className="text-base text-slate-300 leading-relaxed max-w-3xl">
                Curriculum Flow unifies six institutional domains built on a shared tenant-isolated
                PostgreSQL schema and mandatory SIRAT identity foundation (F0). Each school enables
                the exact suites and capabilities approved for its deployment.
              </p>
            </div>
            <div className="lg:col-span-4 lg:text-right text-xs text-slate-400 space-y-1">
              <p className="font-semibold text-slate-200">Capability Transparency Standard</p>
              <p>Core Implemented · Provider-Configured · Readiness-Gated</p>
              <p>Planned or hardware-gated features are explicitly disclosed.</p>
            </div>
          </div>

          {/* Interactive Isolated Public Product Walkthrough */}
          <div id="demo" className="scroll-mt-24 bg-slate-900/70 border border-slate-800 rounded-xl p-6 sm:p-8 space-y-6">
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 pb-5 border-b border-slate-800">
              <div>
                <p className="text-xs font-semibold text-amber-300">
                  Public Interactive Product Walkthrough · Isolated Demonstration
                </p>
                <h3 className="text-xl font-bold text-white mt-1">
                  Explore Curriculum Flow Capabilities Without Signing In
                </h3>
              </div>
              <p className="text-xs text-slate-400 max-w-sm">
                This public explorer displays module architecture and sample workflows only. It is
                completely isolated from production school workspaces and live tenant data.
              </p>
            </div>

            {/* Interactive Segmented Pillar Controls */}
            <div
              role="tablist"
              aria-label="Curriculum Flow functional pillars"
              className="flex flex-wrap items-center gap-1.5 p-1 bg-slate-950 border border-slate-800 rounded-lg"
            >
              {ISOLATED_DEMO_PILLARS.map(pillar => {
                const isActive = pillar.id === activeDemoPillar;
                return (
                  <button
                    key={pillar.id}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    onClick={() => setActiveDemoPillar(pillar.id)}
                    className={`px-3 py-2 text-xs font-semibold rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                      isActive
                        ? 'bg-emerald-600 text-white'
                        : 'text-slate-300 hover:text-white hover:bg-slate-900'
                    }`}
                  >
                    {pillar.label}
                  </button>
                );
              })}
            </div>

            {/* Selected Pillar Demonstration Detail */}
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 pt-2">
              <div className="lg:col-span-7 space-y-4">
                <div className="space-y-1">
                  <p className="text-xs font-medium text-emerald-400">{selectedDemo.readinessLabel}</p>
                  <h4 className="text-xl font-bold text-white">{selectedDemo.label}</h4>
                  <p className="text-xs text-slate-400 font-mono">{selectedDemo.canonicalModules}</p>
                </div>
                <p className="text-sm text-slate-300 leading-relaxed">{selectedDemo.summary}</p>
                <ul className="space-y-2.5 text-sm text-slate-200">
                  {selectedDemo.workflowSteps.map((step, i) => (
                    <li key={i} className="flex items-start gap-2.5">
                      <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                      <span>{step}</span>
                    </li>
                  ))}
                </ul>
                {selectedDemo.disclosure && (
                  <p className="text-xs text-amber-200/90 pt-2 border-t border-slate-800">
                    Operational readiness note: {selectedDemo.disclosure}
                  </p>
                )}
              </div>

              <div className="lg:col-span-5 flex flex-col justify-between gap-4 bg-slate-950 border border-slate-800 rounded-lg p-5">
                <div className="space-y-4">
                  <p className="text-xs font-semibold text-slate-400">
                    Demonstration Specification
                  </p>
                  <dl className="space-y-3 text-xs">
                    {selectedDemo.sampleSnapshot.map((row, idx) => (
                      <div key={idx} className="pb-3 border-b border-slate-800/80 last:border-b-0 last:pb-0">
                        <dt className="text-slate-400">{row.label}</dt>
                        <dd className="text-white font-semibold mt-0.5">{row.value}</dd>
                      </div>
                    ))}
                  </dl>
                </div>

                <div className="pt-4 border-t border-slate-800 flex flex-wrap items-center gap-3">
                  <button
                    type="button"
                    onClick={handleStartOnboarding}
                    className="px-4 py-2 text-xs font-bold bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg transition-colors cursor-pointer whitespace-nowrap"
                  >
                    Request Institutional Deployment
                  </button>
                  <button
                    type="button"
                    onClick={() => openSchoolSignInPortal()}
                    className="px-3.5 py-2 text-xs font-semibold text-slate-200 hover:text-white border border-slate-700 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
                  >
                    Existing School Sign In
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* ------------------------------------------------------------- */}
      {/* 4. ACADEMIC MANAGEMENT ECOSYSTEM                              */}
      {/* ------------------------------------------------------------- */}
      <section id="academics" className="scroll-mt-20 py-20 border-b border-slate-800/80">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 space-y-10">
          <div className="max-w-3xl space-y-2">
            <p className="text-xs font-semibold text-emerald-400">02. Academic Management Ecosystem</p>
            <h2 className="text-3xl font-bold text-white tracking-tight text-balance">
              Structured Curriculum Delivery, Assessment &amp; Academic Continuity
            </h2>
            <p className="text-sm sm:text-base text-slate-300 leading-relaxed">
              Every academic module shares a single curriculum backbone so syllabi, classroom lesson
              delivery, continuous assessment, examinations, and remedial plans stay synchronized.
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
            <article className="p-6 bg-slate-900/60 border border-slate-800 rounded-xl space-y-3">
              <BookOpen className="w-5 h-5 text-emerald-400" />
              <h3 className="text-base font-bold text-white">NERDC Curriculum Management (F5)</h3>
              <p className="text-xs text-slate-400">Curriculum Intelligence · Core Implemented</p>
              <p className="text-sm text-slate-300 leading-relaxed">
                Preloaded NERDC basic and senior secondary curriculum reference with performance
                objectives, teaching aids, and term schemes of work. AI curriculum advisory
                operates when Vertex AI credentials are enabled.
              </p>
            </article>

            <article className="p-6 bg-slate-900/60 border border-slate-800 rounded-xl space-y-3">
              <FileText className="w-5 h-5 text-emerald-400" />
              <h3 className="text-base font-bold text-white">Academic Planning &amp; Teaching (F6)</h3>
              <p className="text-xs text-slate-400">Lesson Planning &amp; Delivery · Core Implemented</p>
              <p className="text-sm text-slate-300 leading-relaxed">
                Session and term calendars, class timetables, teacher lesson-note drafting,
                structured HOD approval chains, and verified syllabus delivery tracking.
              </p>
            </article>

            <article className="p-6 bg-slate-900/60 border border-slate-800 rounded-xl space-y-3">
              <Award className="w-5 h-5 text-emerald-400" />
              <h3 className="text-base font-bold text-white">Academic Records &amp; Results (F10)</h3>
              <p className="text-xs text-slate-400">Academic Records &amp; Reporting · Core Implemented</p>
              <p className="text-sm text-slate-300 leading-relaxed">
                Continuous assessment aggregation, examination broadsheets, transcript boundaries,
                promotion workflows, and institutional report-card generation under strict audit
                control.
              </p>
            </article>
          </div>
        </div>
      </section>

      {/* ------------------------------------------------------------- */}
      {/* 5. SCHOOL ADMINISTRATION & MANAGEMENT                         */}
      {/* ------------------------------------------------------------- */}
      <section id="administration" className="scroll-mt-20 py-20 border-b border-slate-800/80 bg-[#070B12]">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 space-y-10">
          <div className="max-w-3xl space-y-2">
            <p className="text-xs font-semibold text-emerald-400">03. School Administration &amp; Management</p>
            <h2 className="text-3xl font-bold text-white tracking-tight text-balance">
              Admissions, Student Records, Staff HR &amp; Institutional Governance
            </h2>
            <p className="text-sm sm:text-base text-slate-300 leading-relaxed">
              Structured administrative control across student lifecycles, academic departments,
              personnel management, and auditable leadership approvals.
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
            <article className="p-6 bg-slate-900/60 border border-slate-800 rounded-xl space-y-2.5">
              <Building2 className="w-5 h-5 text-emerald-400" />
              <h3 className="text-base font-bold text-white">School Structure (F1)</h3>
              <p className="text-xs text-slate-300 leading-relaxed">
                School identity, academic sessions, term structures, departments, class arms, and
                administrative permission boundaries.
              </p>
            </article>

            <article className="p-6 bg-slate-900/60 border border-slate-800 rounded-xl space-y-2.5">
              <Users className="w-5 h-5 text-emerald-400" />
              <h3 className="text-base font-bold text-white">Admissions &amp; Enrolment (F2)</h3>
              <p className="text-xs text-slate-300 leading-relaxed">
                Student information registers, guardian linkages, lifecycle transitions (applicant
                to graduate), and verifiable transfer records.
              </p>
            </article>

            <article className="p-6 bg-slate-900/60 border border-slate-800 rounded-xl space-y-2.5">
              <ClipboardCheck className="w-5 h-5 text-emerald-400" />
              <h3 className="text-base font-bold text-white">Staff &amp; CF-HR Suite (F3)</h3>
              <p className="text-xs text-slate-300 leading-relaxed">
                Staff records, teaching assignments, designations, TRCN credential tracking, and
                institutional human resources workflows.
              </p>
            </article>

            <article className="p-6 bg-slate-900/60 border border-slate-800 rounded-xl space-y-2.5">
              <ShieldCheck className="w-5 h-5 text-emerald-400" />
              <h3 className="text-base font-bold text-white">Approvals &amp; Governance</h3>
              <p className="text-xs text-slate-300 leading-relaxed">
                Principal and Proprietor approval controls, reusable feature governance, and
                exportable administrative oversight reporting.
              </p>
            </article>
          </div>
        </div>
      </section>

      {/* ------------------------------------------------------------- */}
      {/* 6. FINANCE & BURSARY                                          */}
      {/* ------------------------------------------------------------- */}
      <section id="finance" className="scroll-mt-20 py-20 border-b border-slate-800/80">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 space-y-10">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
            <div className="lg:col-span-5 space-y-3">
              <p className="text-xs font-semibold text-amber-400">04. Finance &amp; Bursary (F11)</p>
              <h2 className="text-3xl font-bold text-white tracking-tight text-balance">
                Accountable Fee Governance, Bursary Ledgers &amp; Financial Approvals
              </h2>
              <p className="text-sm sm:text-base text-slate-300 leading-relaxed">
                Separates fee-policy authoring, Principal approval, and Proprietor settlement
                account authorization so institutional funds remain transparent and auditable.
              </p>
              <p className="text-xs text-amber-200/90 pt-2">
                Infrastructure disclosure: Fee policy governance, settlement account request
                workflows, and bursary accounting are implemented; live payment provider execution
                (Paystack, OPay, Flutterwave) remains fail-closed until provider credentials and
                live billing activation are enabled.
              </p>
            </div>

            <div className="lg:col-span-7 grid grid-cols-1 sm:grid-cols-2 gap-6">
              <article className="p-6 bg-slate-900/60 border border-slate-800 rounded-xl space-y-2">
                <CreditCard className="w-5 h-5 text-amber-400" />
                <h3 className="text-base font-bold text-white">Immutable Fee Policies</h3>
                <p className="text-xs text-slate-300 leading-relaxed">
                  Versioned term fee schedules with effective-date resolution, Principal sign-off,
                  and full supersession history.
                </p>
              </article>

              <article className="p-6 bg-slate-900/60 border border-slate-800 rounded-xl space-y-2">
                <ShieldCheck className="w-5 h-5 text-amber-400" />
                <h3 className="text-base font-bold text-white">Settlement Account Governance</h3>
                <p className="text-xs text-slate-300 leading-relaxed">
                  Principal proposals and Proprietor verification workflows for institutional
                  settlement accounts prior to any PSP activation.
                </p>
              </article>

              <article className="p-6 bg-slate-900/60 border border-slate-800 rounded-xl space-y-2">
                <FileText className="w-5 h-5 text-amber-400" />
                <h3 className="text-base font-bold text-white">Bursary Accounting &amp; Reporting</h3>
                <p className="text-xs text-slate-300 leading-relaxed">
                  Structured student billing ledgers, payment reconciliation records, and
                  auditor-ready institutional financial summaries.
                </p>
              </article>

              <article className="p-6 bg-slate-900/60 border border-slate-800 rounded-xl space-y-2">
                <Layers className="w-5 h-5 text-amber-400" />
                <h3 className="text-base font-bold text-white">Commercial &amp; PSP Readiness</h3>
                <p className="text-xs text-slate-300 leading-relaxed">
                  Multi-split PSP architecture integrated with Curriculum Server’s authoritative
                  commercial catalog (activated only when Finance publishes live pricing and PSP
                  credentials are configured).
                </p>
              </article>
            </div>
          </div>
        </div>
      </section>

      {/* ------------------------------------------------------------- */}
      {/* 7. CAMPUS OPERATIONS                                          */}
      {/* ------------------------------------------------------------- */}
      <section id="campus-operations" className="scroll-mt-20 py-20 border-b border-slate-800/80 bg-[#070B12]">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 space-y-10">
          <div className="max-w-3xl space-y-2">
            <p className="text-xs font-semibold text-emerald-400">05. Campus Operations (F4 · F14 · F15)</p>
            <h2 className="text-3xl font-bold text-white tracking-tight text-balance">
              Attendance, Campus Security, Boarding, Transport &amp; Digital Library
            </h2>
            <p className="text-sm sm:text-base text-slate-300 leading-relaxed">
              Modular operational capabilities that schools activate selectively based on their
              campus profile—from day schools to full boarding colleges.
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
            <article className="p-6 bg-slate-900/60 border border-slate-800 rounded-xl space-y-2.5">
              <ScanFace className="w-5 h-5 text-teal-400" />
              <h3 className="text-base font-bold text-white">Attendance &amp; Biometric Support (F4)</h3>
              <p className="text-xs text-amber-300">Registers Ready · Hardware Device Ingestion Gated</p>
              <p className="text-sm text-slate-300 leading-relaxed">
                Daily attendance and punctuality registers. Biometric/RFID terminal provisioning and
                ingestion pipelines are implemented in code and gated pending campus hardware
                readiness.
              </p>
            </article>

            <article className="p-6 bg-slate-900/60 border border-slate-800 rounded-xl space-y-2.5">
              <ShieldCheck className="w-5 h-5 text-emerald-400" />
              <h3 className="text-base font-bold text-white">Gate Security &amp; Guardian Pickup (F14)</h3>
              <p className="text-xs text-emerald-400">Core Implemented</p>
              <p className="text-sm text-slate-300 leading-relaxed">
                Verified guardian pickup authorization, visitor and gate accountability records, and
                ward release verification for student safety.
              </p>
            </article>

            <article className="p-6 bg-slate-900/60 border border-slate-800 rounded-xl space-y-2.5">
              <BedDouble className="w-5 h-5 text-emerald-400" />
              <h3 className="text-base font-bold text-white">Boarding &amp; Hostel Management (F15)</h3>
              <p className="text-xs text-emerald-400">Optional Sub-Capability · Provisionable</p>
              <p className="text-sm text-slate-300 leading-relaxed">
                Dormitory room and bed allocations, exeat requests and approvals, boarding roll
                calls, and dining/dietary administration.
              </p>
            </article>

            <article className="p-6 bg-slate-900/60 border border-slate-800 rounded-xl space-y-2.5">
              <Bus className="w-5 h-5 text-emerald-400" />
              <h3 className="text-base font-bold text-white">School Transport &amp; Fleet (F15)</h3>
              <p className="text-xs text-amber-300">Routes &amp; Manifests Ready · Live GPS Planned/Deferred</p>
              <p className="text-sm text-slate-300 leading-relaxed">
                School-owned transport routes, vehicles, stops, and student passenger manifests.
                Central live GPS vehicle telemetry is explicitly planned and readiness-gated.
              </p>
            </article>

            <article className="p-6 bg-slate-900/60 border border-slate-800 rounded-xl space-y-2.5">
              <Library className="w-5 h-5 text-emerald-400" />
              <h3 className="text-base font-bold text-white">Digital Library &amp; Resources (F15)</h3>
              <p className="text-xs text-emerald-400">Optional Sub-Capability · Provisionable</p>
              <p className="text-sm text-slate-300 leading-relaxed">
                School-owned digital library catalogues, lending workflows, textbook access, and
                quota-enforced document storage via Central Storage Services.
              </p>
            </article>

            <article className="p-6 bg-slate-900/60 border border-slate-800 rounded-xl space-y-2.5">
              <Layers className="w-5 h-5 text-emerald-400" />
              <h3 className="text-base font-bold text-white">Offline &amp; Hybrid Sync</h3>
              <p className="text-xs text-emerald-400">Persistent PWA Sync Implemented</p>
              <p className="text-sm text-slate-300 leading-relaxed">
                Authenticated, idempotent PostgreSQL sync checkpoints designed to protect school
                operations across intermittent campus network conditions.
              </p>
            </article>
          </div>
        </div>
      </section>

      {/* ------------------------------------------------------------- */}
      {/* 8. TEACHING, LEARNING & EXAMINATIONS                          */}
      {/* ------------------------------------------------------------- */}
      <section id="teaching" className="scroll-mt-20 py-20 border-b border-slate-800/80">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 space-y-10">
          <div className="max-w-3xl space-y-2">
            <p className="text-xs font-semibold text-emerald-400">06. Teaching, Learning &amp; Examinations</p>
            <h2 className="text-3xl font-bold text-white tracking-tight text-balance">
              From Classroom Lesson Approvals to Secure CBT &amp; Adaptive Remediation
            </h2>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
            <article className="p-6 bg-slate-900/70 border border-slate-800 rounded-xl space-y-2.5">
              <FileText className="w-5 h-5 text-emerald-400" />
              <h3 className="text-base font-bold text-white">Lesson Approval Chain (F6)</h3>
              <p className="text-xs text-slate-300 leading-relaxed">
                Structured HOD review workflows ensuring lesson notes align with NERDC objectives
                before classroom delivery.
              </p>
            </article>

            <article className="p-6 bg-slate-900/70 border border-slate-800 rounded-xl space-y-2.5">
              <BookOpen className="w-5 h-5 text-emerald-400" />
              <h3 className="text-base font-bold text-white">Question Bank &amp; Blueprints (F7)</h3>
              <p className="text-xs text-slate-300 leading-relaxed">
                Instance-owned objective, theory, and practical item banks with teacher scoping,
                review approvals, and exam blueprint construction.
              </p>
            </article>

            <article className="p-6 bg-slate-900/70 border border-slate-800 rounded-xl space-y-2.5">
              <Laptop className="w-5 h-5 text-emerald-400" />
              <h3 className="text-base font-bold text-white">Secure CBT Delivery (F8)</h3>
              <p className="text-xs text-slate-300 leading-relaxed">
                Browser lockdown exam sessions, randomized item delivery, and automated scoring
                integration. Managed OS kiosk profiles require enrolled lab devices.
              </p>
            </article>

            <article className="p-6 bg-slate-900/70 border border-slate-800 rounded-xl space-y-2.5">
              <Sparkles className="w-5 h-5 text-emerald-400" />
              <h3 className="text-base font-bold text-white">Adaptive Remedial Engine (F9)</h3>
              <p className="text-xs text-slate-300 leading-relaxed">
                Identifies subject and topic gaps from assessment outcomes and organizes targeted
                remedial learning units for students.
              </p>
            </article>
          </div>
        </div>
      </section>

      {/* ------------------------------------------------------------- */}
      {/* 9. PARENT, STUDENT & STAFF ENGAGEMENT                         */}
      {/* ------------------------------------------------------------- */}
      <section id="engagement" className="scroll-mt-20 py-20 border-b border-slate-800/80 bg-[#070B12]">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 space-y-10">
          <div className="max-w-3xl space-y-2">
            <p className="text-xs font-semibold text-emerald-400">07. Communications &amp; Stakeholder Engagement</p>
            <h2 className="text-3xl font-bold text-white tracking-tight text-balance">
              Role-Aware Portals &amp; Institutional Messaging Across Your School Community
            </h2>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
            <article className="p-6 bg-slate-900/60 border border-slate-800 rounded-xl space-y-2.5">
              <Users className="w-5 h-5 text-emerald-400" />
              <h3 className="text-base font-bold text-white">Parent &amp; Guardian Portal (F12)</h3>
              <p className="text-sm text-slate-300 leading-relaxed">
                Strict ward-scoped access to attendance logs, continuous assessment results, fee
                schedules, and authorized pickup security without cross-family exposure.
              </p>
            </article>

            <article className="p-6 bg-slate-900/60 border border-slate-800 rounded-xl space-y-2.5">
              <GraduationCap className="w-5 h-5 text-emerald-400" />
              <h3 className="text-base font-bold text-white">Student &amp; Teacher Collaboration</h3>
              <p className="text-sm text-slate-300 leading-relaxed">
                Dedicated teacher workspaces for delivery tracking and grading alongside student
                views for timetables, remedial tasks, and exam schedules.
              </p>
            </article>

            <article className="p-6 bg-slate-900/60 border border-slate-800 rounded-xl space-y-2.5">
              <MessageSquare className="w-5 h-5 text-teal-400" />
              <h3 className="text-base font-bold text-white">Messaging Gateway &amp; Notices (F13)</h3>
              <p className="text-sm text-slate-300 leading-relaxed">
                Central Messaging &amp; Authentication Gateway (CMAG) routes institutional notices
                and login OTPs without storing third-party API secrets inside school configs.
                External SMS/WhatsApp dispatch requires live CMAG provider credentials.
              </p>
            </article>
          </div>
        </div>
      </section>

      {/* ------------------------------------------------------------- */}
      {/* 10. INSTITUTIONAL INTELLIGENCE & REPORTING                    */}
      {/* ------------------------------------------------------------- */}
      <section id="intelligence" className="scroll-mt-20 py-20 border-b border-slate-800/80">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-12 items-start">
            <div className="lg:col-span-6 space-y-4">
              <p className="text-xs font-semibold text-emerald-400">08. Institutional Intelligence &amp; Oversight</p>
              <h2 className="text-3xl font-bold text-white tracking-tight text-balance">
                Management Dashboards, Academic Analytics &amp; Cryptographic Accountability
              </h2>
              <p className="text-sm sm:text-base text-slate-300 leading-relaxed">
                Curriculum Flow gives school proprietors, principals, and quality-assurance leads
                clear visibility into academic performance, staff delivery compliance, and
                operational exceptions.
              </p>
              <ul className="space-y-3 pt-2 text-sm text-slate-300">
                <li className="flex items-start gap-2.5">
                  <BarChart3 className="w-4 h-4 text-emerald-400 shrink-0 mt-1" />
                  <span>Command Center and Academic Analytics across classes, subjects, and terms.</span>
                </li>
                <li className="flex items-start gap-2.5">
                  <Sparkles className="w-4 h-4 text-emerald-400 shrink-0 mt-1" />
                  <span>School Intelligence Layer (SIL) operational summaries scoped strictly to the school’s own tenant records.</span>
                </li>
                <li className="flex items-start gap-2.5">
                  <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0 mt-1" />
                  <span>Quality Assurance reviews and immutable audit trails for grade changes, financial policies, and IAM actions.</span>
                </li>
              </ul>
            </div>

            {/* Security & Role Enforcement Matrix */}
            <div id="security" className="scroll-mt-24 lg:col-span-6 bg-slate-900/80 border border-slate-800 rounded-xl p-6 space-y-4">
              <div className="flex items-center justify-between pb-3 border-b border-slate-800">
                <h3 className="text-sm font-bold text-white">Server-Enforced Role &amp; Privacy Boundaries</h3>
                <span className="text-xs text-emerald-400">NDPR &amp; FERPA Aligned</span>
              </div>
              <p className="text-xs text-slate-400 leading-relaxed">
                Every school instance enforces local SIRAT authentication (F0), refresh-token
                rotation, and PostgreSQL forced Row-Level Security. Permissions are verified
                server-side and can never be escalated from the browser.
              </p>
              <div className="space-y-2.5 text-xs">
                <div className="p-3 bg-slate-950 border border-slate-800/80 rounded-lg flex items-center justify-between gap-4">
                  <span className="font-semibold text-white">Proprietor &amp; Principal</span>
                  <span className="text-emerald-400 text-right">Institutional Governance &amp; Approvals</span>
                </div>
                <div className="p-3 bg-slate-950 border border-slate-800/80 rounded-lg flex items-center justify-between gap-4">
                  <span className="font-semibold text-white">Subject Teacher / HOD</span>
                  <span className="text-emerald-400 text-right">Assigned Class Delivery &amp; Assessment</span>
                </div>
                <div className="p-3 bg-slate-950 border border-slate-800/80 rounded-lg flex items-center justify-between gap-4">
                  <span className="font-semibold text-white">Bursar &amp; Finance Office</span>
                  <span className="text-emerald-400 text-right">Fee Policies &amp; Billing (No Grade Edits)</span>
                </div>
                <div className="p-3 bg-slate-950 border border-slate-800/80 rounded-lg flex items-center justify-between gap-4">
                  <span className="font-semibold text-white">Student &amp; Guardian Portal</span>
                  <span className="text-emerald-400 text-right">Strictly Scoped Individual / Ward Records</span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* ------------------------------------------------------------- */}
      {/* 11. INTEGRATED PLATFORM ARCHITECTURE (3 DISTINCT IDENTITIES)  */}
      {/* ------------------------------------------------------------- */}
      <section id="architecture" className="scroll-mt-20 py-20 border-b border-slate-800/80 bg-[#070B12]">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 space-y-10">
          <div className="flex flex-col md:flex-row md:items-end justify-between gap-6">
            <div className="max-w-3xl space-y-2">
              <p className="text-xs font-semibold text-emerald-400">09. Integrated Platform Architecture</p>
              <h2 className="text-3xl font-bold text-white tracking-tight text-balance">
                Three Distinct Application Environments with Clear Security Boundaries
              </h2>
              <p className="text-sm sm:text-base text-slate-300 leading-relaxed">
                Curriculum Server, Curriculum Flow, and each provisioned school instance operate
                with separate domains, identities, and authentication planes.
              </p>
            </div>
            <button
              type="button"
              onClick={onSwitchToServer}
              data-canonical-destination={CANONICAL_LANDING_URLS.SERVER}
              title={`Visit Curriculum Server (${CANONICAL_LANDING_URLS.SERVER})`}
              className="self-start md:self-auto px-4 py-2.5 text-xs font-semibold text-slate-200 hover:text-white border border-slate-700 hover:border-slate-500 rounded-lg transition-colors inline-flex items-center gap-2 cursor-pointer whitespace-nowrap"
            >
              <span>Visit Curriculum Server Platform</span>
              <ExternalLink className="w-3.5 h-3.5 text-purple-400" />
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
            <article className="p-6 bg-slate-900/70 border border-slate-800 rounded-xl space-y-3">
              <p className="text-xs font-mono text-purple-400">curriculumserver.com.ng</p>
              <h3 className="text-lg font-bold text-white">1. Curriculum Server</h3>
              <p className="text-sm text-slate-300 leading-relaxed">
                Corporate infrastructure platform, institutional onboarding, provisioning
                orchestration (CFIPRE), authoritative commercial price-book governance, and
                platform administration.
              </p>
            </article>

            <article className="p-6 bg-slate-900/70 border border-emerald-700/50 rounded-xl space-y-3">
              <p className="text-xs font-mono text-emerald-400">curriculumflow.com.ng</p>
              <h3 className="text-lg font-bold text-white">2. Curriculum Flow</h3>
              <p className="text-sm text-slate-300 leading-relaxed">
                Corporate institutional ERP product website, public product discovery, isolated
                product walkthroughs, and secure authentication entry to authorised school
                environments.
              </p>
            </article>

            <article className="p-6 bg-slate-900/70 border border-slate-800 rounded-xl space-y-3">
              <p className="text-xs font-mono text-teal-400">&lt;school&gt;.curriculumflow.com.ng</p>
              <h3 className="text-lg font-bold text-white">3. Provisioned School Instance</h3>
              <p className="text-sm text-slate-300 leading-relaxed">
                Individual school-branded homepage, SIRAT local authentication, school-specific
                module entitlements, and tenant-isolated operational workspace on a school
                subdomain or verified custom domain.
              </p>
            </article>
          </div>
        </div>
      </section>

      {/* ------------------------------------------------------------- */}
      {/* 12. INSTITUTIONAL DEPLOYMENT & ONBOARDING                     */}
      {/* ------------------------------------------------------------- */}
      <section id="deployment" className="scroll-mt-20 py-20 border-b border-slate-800/80">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 space-y-10">
          <div className="max-w-3xl space-y-2">
            <p className="text-xs font-semibold text-emerald-400">10. Institutional Deployment &amp; Onboarding</p>
            <h2 className="text-3xl font-bold text-white tracking-tight text-balance">
              Governed Transition From Product Discovery to School Possession
            </h2>
            <p className="text-sm sm:text-base text-slate-300 leading-relaxed">
              Curriculum Flow never bypasses Curriculum Server’s provisioning governance. Every new
              school follows a verifiable, human-approved onboarding lifecycle.
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6">
            <div className="p-5 bg-slate-900/60 border border-slate-800 rounded-xl space-y-2">
              <p className="text-xs font-mono text-emerald-400">Step 01</p>
              <h3 className="text-sm font-bold text-white">Institutional Registration</h3>
              <p className="text-xs text-slate-300 leading-relaxed">
                Prospective schools authenticate via Customer IAM and submit school details, suite
                selections, and architecture preferences.
              </p>
            </div>
            <div className="p-5 bg-slate-900/60 border border-slate-800 rounded-xl space-y-2">
              <p className="text-xs font-mono text-emerald-400">Step 02</p>
              <h3 className="text-sm font-bold text-white">Governance &amp; Provisioning</h3>
              <p className="text-xs text-slate-300 leading-relaxed">
                Curriculum Server validates commercial terms, obtains mandatory Platform
                Administrator approval, and provisions the isolated tenant instance.
              </p>
            </div>
            <div className="p-5 bg-slate-900/60 border border-slate-800 rounded-xl space-y-2">
              <p className="text-xs font-mono text-emerald-400">Step 03</p>
              <h3 className="text-sm font-bold text-white">Account Activation</h3>
              <p className="text-xs text-slate-300 leading-relaxed">
                The designated school administrator verifies their single-use activation link and
                sets credentials through the school’s SIRAT security portal.
              </p>
            </div>
            <div className="p-5 bg-slate-900/60 border border-slate-800 rounded-xl space-y-2">
              <p className="text-xs font-mono text-emerald-400">Step 04</p>
              <h3 className="text-sm font-bold text-white">Workspace Possession</h3>
              <p className="text-xs text-slate-300 leading-relaxed">
                Authenticated representatives enter their verified school workspace with correct
                branding, enabled modules, and tenant-scoped data.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={handleStartOnboarding}
              className="px-5 py-3 text-sm font-bold bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg transition-colors inline-flex items-center gap-2 cursor-pointer whitespace-nowrap"
            >
              <span>Deploy Curriculum Flow</span>
              <ArrowRight className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={handleStartOnboarding}
              className="px-5 py-3 text-sm font-semibold bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-200 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
            >
              Enquire About Institutional Adoption
            </button>
          </div>
        </div>
      </section>

      {/* ------------------------------------------------------------- */}
      {/* 13. FREQUENTLY ASKED QUESTIONS                                */}
      {/* ------------------------------------------------------------- */}
      <section id="faq" className="scroll-mt-20 py-20 border-b border-slate-800/80 bg-[#070B12]">
        <div className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="space-y-2">
            <p className="text-xs font-semibold text-emerald-400">11. Frequently Asked Questions</p>
            <h2 className="text-3xl font-bold text-white tracking-tight">
              Institutional Questions &amp; Operational Clarity
            </h2>
          </div>

          <div className="mt-8 space-y-3">
            {faqItems.map((item, idx) => (
              <div
                key={idx}
                className="bg-slate-900/60 border border-slate-800 rounded-xl overflow-hidden"
              >
                <button
                  type="button"
                  onClick={() => setActiveFaq(prev => (prev === idx ? null : idx))}
                  aria-expanded={activeFaq === idx}
                  className="w-full px-6 py-4 text-left flex items-center justify-between gap-4 text-sm sm:text-base font-semibold text-white cursor-pointer"
                >
                  <span>{item.q}</span>
                  {activeFaq === idx ? (
                    <ChevronUp className="w-4 h-4 text-emerald-400 shrink-0" />
                  ) : (
                    <ChevronDown className="w-4 h-4 text-slate-400 shrink-0" />
                  )}
                </button>
                {activeFaq === idx && (
                  <div className="px-6 pb-5 text-sm text-slate-300 leading-relaxed border-t border-slate-800/70 pt-3">
                    {item.a}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ------------------------------------------------------------- */}
      {/* 14. FINAL INSTITUTIONAL ONBOARDING CTA                        */}
      {/* ------------------------------------------------------------- */}
      <section className="py-20 border-b border-slate-800/80">
        <div className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 text-center space-y-6">
          <h2 className="text-3xl sm:text-4xl font-bold text-white tracking-tight text-balance">
            Bring Structured Institutional Operations to Your School
          </h2>
          <p className="text-base text-slate-300 max-w-2xl mx-auto leading-relaxed">
            Begin institutional registration through Curriculum Server’s governed onboarding
            workflow, or sign in directly to your school’s provisioned Curriculum Flow environment.
          </p>

          <div className="pt-2 flex flex-wrap items-center justify-center gap-3">
            <button
              type="button"
              onClick={handleStartOnboarding}
              className="px-6 py-3 text-sm font-bold bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg transition-colors inline-flex items-center gap-2 cursor-pointer whitespace-nowrap"
            >
              <span>Get Started</span>
              <ArrowRight className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => openSchoolSignInPortal()}
              className="px-6 py-3 text-sm font-semibold bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-200 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
            >
              Institutional Sign In
            </button>
          </div>
        </div>
      </section>

      {/* ------------------------------------------------------------- */}
      {/* 15. SHARED CORPORATE FOOTER                                   */}
      {/* ------------------------------------------------------------- */}
      <LandingFooter
        variant="curriculum_flow"
        footer={footerConfig}
        canEditFooter={false}
        onSwitchToServer={onSwitchToServer}
        onOpenUniversalOnboarding={handleStartOnboarding}
        onOpenSchoolSignIn={() => openSchoolSignInPortal()}
      />
    </div>
  );
};
