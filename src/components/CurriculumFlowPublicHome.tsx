import React, { useEffect, useState } from 'react';
import type {
  CentralWebsiteConfiguration,
  LandingFooterConfig
} from '../types/homepageEngine';
import { createDefaultLandingFooter } from '../data/homepageTemplatesData';
import { createDefaultCentralWebsiteConfig } from '../data/centralWebsiteDefaults';
import { homepageClient } from '../services/homepageClient';
import type { SchoolInstitutionalIdentity } from '../../packages/shared-types/src/apiContracts';
import { unifiedApiClient } from '../services/unifiedApiClient';
import { CANONICAL_LANDING_URLS, setActiveApplication } from '../services/domainRouter';
import { LandingFooter } from './LandingFooter';

export type CurriculumFlowPublicTab =
  | 'command_center'
  | 'curriculum_explorer'
  | 'lesson_approval_chain'
  | 'delivery_tracker'
  | 'nerdc_2026_tracker'
  | 'student_enrollment'
  | 'attendance_operations'
  | 'school_finance_hub'
  | 'governance_audit'
  | 'staff_directory'
  | 'academic_management'
  | 'parent_engagement'
  | 'student_portal'
  | 'cbt_assessments'
  | 'academic_intelligence';

interface CurriculumFlowPublicHomeProps {
  onEnterSchoolWorkspace: () => void;
  onAuthenticatedSchool?: (school: SchoolInstitutionalIdentity) => void;
  onOpenSchoolSignIn?: (tenantId?: string) => void;
  onSelectRoleLogin?: (role: string) => void;
  onOpenWorkspaceTab?: (tab: CurriculumFlowPublicTab) => void;
  onOpenUniversalOnboarding?: () => void;
  onSwitchToServer: () => void;
  onOpenFlowAdminConsole?: () => void;
  initialFooter?: LandingFooterConfig;
  websiteConfigOverride?: CentralWebsiteConfiguration;
}

type DemoTabKey = 'academics' | 'admin' | 'finance' | 'operations' | 'parents';

interface DemoTabConfig {
  id: DemoTabKey;
  label: string;
  badge: string;
  title: string;
  desc: string;
  steps: string[];
  note: string;
}

const DEMO_TABS: DemoTabConfig[] = [
  {
    id: 'academics',
    label: 'Academics & Exams',
    badge: 'Ready to use',
    title: 'Academics & Exams',
    desc: 'Keep teachers, department heads, and students on the same page from lesson planning to final report cards.',
    steps: [
      'Teachers submit weekly lesson notes aligned with NERDC 2026 for quick HOD approval.',
      'Test scores and computer-based exam results flow straight into term broadsheets.',
      'Students who struggle on a topic get targeted revision tasks automatically.'
    ],
    note: 'Optional AI lesson-note help and managed exam-lab device locks can be turned on whenever your school is ready.'
  },
  {
    id: 'admin',
    label: 'Admissions & Staff',
    badge: 'Ready to use',
    title: 'Admissions & Staff',
    desc: 'Manage the entire school lifecycle—from new student admissions to staff records and approvals.',
    steps: [
      'Enroll new students, assign class arms, and link verified parents or guardians.',
      'Keep staff profiles, subjects taught, and HR requests organized in one place.',
      'Route key school decisions through Principal and Proprietor approval.'
    ],
    note: 'All records stay strictly private to your school.'
  },
  {
    id: 'finance',
    label: 'Fees & Bursary',
    badge: 'Live payments activated on verification',
    title: 'Fees & Bursary',
    desc: 'Keep school fees transparent with clear term schedules and leadership sign-off.',
    steps: [
      'Bursars prepare term fee schedules for Principal review before they go live.',
      'Proprietors verify the school bank account before online payouts are turned on.',
      'Every fee update and payment is recorded in a permanent audit log.'
    ],
    note: 'Supports Paystack, OPay, and Flutterwave once your school settlement account is verified.'
  },
  {
    id: 'operations',
    label: 'Campus Operations',
    badge: 'Optional add-ons available',
    title: 'Campus Operations',
    desc: 'Coordinate everyday campus life from the front gate to the boarding house.',
    steps: [
      'Take daily attendance and link it directly to parent notifications.',
      'Verify authorized guardians at the gate before student pickup.',
      'Turn on Digital Library, Boarding & Exeat, or School Transport as needed.'
    ],
    note: 'Biometric/RFID scanners work once campus hardware is installed. Live bus GPS tracking is coming soon.'
  },
  {
    id: 'parents',
    label: 'Parent & Alerts',
    badge: 'Ready to use',
    title: 'Parents & Alerts',
    desc: 'Keep families informed without messy group chats or leaked information.',
    steps: [
      'Parents log in to see only their own child’s attendance, grades, and fee balance.',
      'Send school-wide notices, fee reminders, and login codes easily.',
      'Reach families in the app, by SMS, or via WhatsApp.'
    ],
    note: 'External SMS and WhatsApp delivery is enabled when messaging credits/channels are connected.'
  }
];

export const CurriculumFlowPublicHome: React.FC<CurriculumFlowPublicHomeProps> = ({
  onEnterSchoolWorkspace,
  onAuthenticatedSchool,
  onOpenSchoolSignIn,
  onOpenUniversalOnboarding: _onOpenUniversalOnboarding,
  onSwitchToServer,
  initialFooter,
  websiteConfigOverride
}) => {
  const [centralConfig, setCentralConfig] = useState<CentralWebsiteConfiguration>(
    websiteConfigOverride || createDefaultCentralWebsiteConfig('curriculum_flow')
  );
  const [footer, setFooter] = useState<LandingFooterConfig>(
    websiteConfigOverride?.footer || initialFooter || createDefaultLandingFooter('curriculum_flow')
  );
  const [activeDemoTab, setActiveDemoTab] = useState<DemoTabKey>('academics');

  // Live school portal sign-in form state
  const [schoolCodeInput, setSchoolCodeInput] = useState('');
  const [emailInput, setEmailInput] = useState('');
  const [passwordInput, setPasswordInput] = useState('');
  const [isAuthenticating, setIsAuthenticating] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;

    if (websiteConfigOverride) {
      setCentralConfig(websiteConfigOverride);
      if (websiteConfigOverride.footer) setFooter(websiteConfigOverride.footer);
    } else {
      void homepageClient
        .getPublicCentralWebsite('curriculum_flow')
        .then(cfg => {
          if (active && cfg) {
            setCentralConfig(cfg);
            if (!initialFooter && cfg.footer) setFooter(cfg.footer);
          }
        })
        .catch(() => {
          // Retain canonical default configuration when offline
        });
    }

    if (!initialFooter && !websiteConfigOverride) {
      setFooter(homepageClient.getCachedPlatformFooter('curriculum_flow'));
      void homepageClient
        .getPlatformFooter('curriculum_flow')
        .then(res => {
          if (active && res) setFooter(res);
        })
        .catch(() => {
          // Retain cached/default platform footer when offline
        });
    }
    const unsubCentral = homepageClient.subscribeCentralWebsite('curriculum_flow', next => {
      if (active && !websiteConfigOverride) {
        setCentralConfig(next);
        if (next.footer) setFooter(next.footer);
      }
    });
    const unsubFooter = homepageClient.subscribePlatformFooter('curriculum_flow', next => {
      if (active && !websiteConfigOverride) setFooter(next);
    });
    return () => {
      active = false;
      unsubCentral();
      unsubFooter();
    };
  }, [initialFooter, websiteConfigOverride]);

  const activeDemo = DEMO_TABS.find(tab => tab.id === activeDemoTab) || DEMO_TABS[0];

  const handleStartOnboarding = () => {
    if (onSwitchToServer) {
      onSwitchToServer();
      return;
    }
    setActiveApplication('curriculum_server');
  };

  const openSchoolSignInPortal = (tenantId?: string) => {
    if (onOpenSchoolSignIn) {
      onOpenSchoolSignIn(tenantId);
      return;
    }
    const targetUrl = tenantId
      ? `/?school_admin=login&tenantId=${encodeURIComponent(tenantId)}`
      : '/?school_admin=login';
    window.location.assign(targetUrl);
  };

  const handleInstitutionalLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    const tenantId = schoolCodeInput.trim();
    const email = emailInput.trim().toLowerCase();

    if (!tenantId) {
      setLoginError('Please enter your school code or ID to sign in.');
      return;
    }
    if (!email) {
      setLoginError('Please enter your registered school email address.');
      return;
    }
    if (!passwordInput) {
      setLoginError('Please enter your password to sign in.');
      return;
    }

    setLoginError(null);
    setIsAuthenticating(true);
    try {
      const authRes = await unifiedApiClient.loginSchoolAdministrator(
        tenantId,
        email,
        passwordInput
      );
      if ('requiresMfa' in authRes && authRes.requiresMfa) {
        setLoginError(
          'Two-factor verification is enabled for this account. Redirecting to the School Access Portal...'
        );
        openSchoolSignInPortal(tenantId);
        return;
      }

      const profile = await unifiedApiClient.getMySchool();
      if (!profile || !profile.authenticatedUser) {
        throw new Error(
          'Sign-in could not be verified. Please confirm your school code and try again.'
        );
      }

      setPasswordInput('');
      if (onAuthenticatedSchool) {
        onAuthenticatedSchool(profile);
      } else {
        onEnterSchoolWorkspace();
      }
    } catch (err: unknown) {
      const message =
        err instanceof Error
          ? err.message
          : 'Sign-in failed. Please check your school code, email address, and password.';
      setLoginError(message);
    } finally {
      setIsAuthenticating(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#020617] text-slate-100 antialiased selection:bg-[#10b981]/30 selection:text-white">
      {/* Top Navigation */}
      <header className="sticky top-0 z-50 border-b border-white/10 bg-[#030b16]/90 backdrop-blur-md">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-5 py-4">
          <a
            href="#top"
            className="flex items-center gap-2.5 text-lg font-bold tracking-tight text-white"
          >
            <svg
              className="h-6 w-6 shrink-0 text-[#34d399]"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              viewBox="0 0 24 24"
              aria-hidden="true"
            >
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 14l9-5-9-5-9 5 9 5z" />
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M12 14l6.16-3.422A12.083 12.083 0 0112 21a12.083 12.083 0 01-6.16-10.422L12 14z"
              />
            </svg>
            <span>{centralConfig.header.brandLabel || 'Curriculum Flow'}</span>
          </a>

          <nav className="hidden items-center gap-7 text-sm font-medium text-slate-300 md:flex">
            {centralConfig.header.navLinks.map(link => (
              <a key={link.id} href={link.href} className="transition hover:text-white">
                {link.label}
              </a>
            ))}
          </nav>

          <div className="flex items-center gap-3">
            <button
              type="button"
              data-canonical-destination={CANONICAL_LANDING_URLS.SERVER}
              onClick={onSwitchToServer}
              className="hidden rounded-lg border border-white/15 bg-[#0b1626]/80 px-3.5 py-2 text-xs font-medium text-slate-200 transition hover:border-white/25 hover:bg-white/10 hover:text-white sm:inline-flex sm:items-center sm:gap-1.5 sm:text-sm"
            >
              {centralConfig.header.secondaryCtaLabel || 'Curriculum Server ↗'}
            </button>
            <button
              type="button"
              data-canonical-destination={CANONICAL_LANDING_URLS.SERVER}
              onClick={handleStartOnboarding}
              className="rounded-lg bg-[#10b981] px-4 py-2 text-xs font-semibold text-white shadow-[0_0_20px_rgba(16,185,129,0.35)] transition hover:bg-[#059669] sm:text-sm"
            >
              {centralConfig.header.primaryCtaLabel || 'Onboard School'}
            </button>
          </div>
        </div>
      </header>

      <main id="top">
        {/* Hero Section with Clean School Sign-In Card */}
        <section className="relative overflow-hidden border-b border-white/10 bg-[#020814] py-16 sm:py-24 lg:py-28">
          {/* Ambient emerald radial lighting */}
          <div className="pointer-events-none absolute -top-24 right-[-4rem] h-[30rem] w-[30rem] rounded-full bg-[#10b981]/18 blur-[125px]" />
          <div className="pointer-events-none absolute bottom-[-6rem] right-[10%] h-[22rem] w-[26rem] rounded-full bg-[#059669]/18 blur-[115px]" />
          <div className="pointer-events-none absolute top-1/4 left-[-6rem] h-[22rem] w-[22rem] rounded-full bg-[#0f766e]/12 blur-[120px]" />

          {/* Subtle left circuit-trace illustration */}
          <svg
            aria-hidden="true"
            viewBox="0 0 360 440"
            fill="none"
            className="pointer-events-none absolute top-0 left-0 h-full w-80 select-none opacity-65 sm:w-96"
          >
            <path d="M0 78H78L108 108V162" stroke="#10b981" strokeOpacity="0.18" strokeWidth="1.2" />
            <circle cx="108" cy="162" r="3" fill="#10b981" fillOpacity="0.3" />
            <path d="M148 0V82L186 120V164" stroke="#10b981" strokeOpacity="0.16" strokeWidth="1.2" />
            <circle cx="186" cy="164" r="3" fill="#10b981" fillOpacity="0.28" />
            <path d="M214 0V68L254 108H310" stroke="#10b981" strokeOpacity="0.13" strokeWidth="1.2" />
            <circle cx="310" cy="108" r="2.5" fill="#10b981" fillOpacity="0.24" />
            <path d="M0 198H62L92 228V312L64 340H0" stroke="#10b981" strokeOpacity="0.15" strokeWidth="1.2" />
            <circle cx="92" cy="228" r="2.5" fill="#10b981" fillOpacity="0.25" />
            <path d="M36 0V52L64 80V146" stroke="#10b981" strokeOpacity="0.13" strokeWidth="1.2" />
            <circle cx="64" cy="146" r="2.5" fill="#10b981" fillOpacity="0.24" />
            <path d="M0 302H44L72 274" stroke="#10b981" strokeOpacity="0.14" strokeWidth="1.2" />
            <circle cx="72" cy="274" r="2.5" fill="#10b981" fillOpacity="0.24" />
          </svg>

          <div className="relative mx-auto grid max-w-6xl items-center gap-12 px-5 lg:grid-cols-12">
            {/* Left Copy */}
            <div className="lg:col-span-7">
              <div className="mb-6 inline-flex items-center gap-2 rounded-full border border-[#10b981]/35 bg-[#072621]/80 px-4 py-1.5 text-[11px] font-semibold tracking-[0.07em] uppercase text-[#6ee7b7]">
                <span className="h-2 w-2 rounded-full bg-[#34d399]" />
                {centralConfig.hero.badgeText}
              </div>

              <h1 className="max-w-xl text-4xl font-extrabold tracking-tight text-white sm:text-5xl lg:text-[3.5rem] lg:leading-[1.08]">
                {centralConfig.hero.headline}
              </h1>

              <p className="mt-6 max-w-lg text-base leading-relaxed text-slate-300/90 sm:text-lg">
                {centralConfig.hero.subheadline}
              </p>

              <div className="mt-8 flex flex-wrap items-center gap-4">
                <button
                  type="button"
                  data-canonical-destination={CANONICAL_LANDING_URLS.SERVER}
                  onClick={handleStartOnboarding}
                  className="rounded-xl bg-[#10b981] px-6 py-3.5 text-sm font-semibold text-white shadow-[0_0_28px_rgba(16,185,129,0.5)] transition hover:bg-[#059669]"
                >
                  {centralConfig.hero.primaryCtaLabel}
                </button>
                <a
                  href="#demo"
                  className="rounded-xl border border-white/15 bg-[#0e1726]/85 px-6 py-3.5 text-sm font-semibold text-slate-100 transition hover:border-white/25 hover:bg-white/10"
                >
                  {centralConfig.hero.secondaryCtaLabel}
                </a>
              </div>

              <div className="mt-12 grid max-w-md grid-cols-3 gap-6">
                {centralConfig.hero.trustHighlights.slice(0, 3).map((item, idx) => (
                  <div key={`${item.label}-${idx}`}>
                    <div className="text-base font-bold text-white sm:text-lg">{item.label}</div>
                    <div className="mt-0.5 text-xs text-slate-400">{item.sublabel}</div>
                  </div>
                ))}
              </div>
            </div>

            {/* Right Sign-In Card */}
            <aside id="portal-login" className="lg:col-span-5">
              <div className="rounded-2xl border border-[#10b981]/45 bg-[#0d1726]/95 p-7 shadow-[0_0_60px_rgba(16,185,129,0.28),0_25px_50px_-12px_rgba(0,0,0,0.75)] sm:p-8">
                <div>
                  <div className="flex items-center gap-2.5">
                    <svg
                      className="h-5 w-5 shrink-0 text-[#2dd4bf]"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.9"
                      viewBox="0 0 24 24"
                      aria-hidden="true"
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z"
                      />
                    </svg>
                    <h2 className="text-xl font-bold text-white">School Portal Sign In</h2>
                  </div>
                  <p className="mt-1 text-xs text-slate-400 sm:text-sm">
                    For staff, students, and parents.
                  </p>
                </div>

                <form id="school-login" onSubmit={handleInstitutionalLogin} className="mt-6 space-y-4">
                  <div>
                    <label
                      htmlFor="schoolId"
                      className="mb-1.5 block text-xs font-medium text-slate-200"
                    >
                      School Code / ID
                    </label>
                    <input
                      id="schoolId"
                      type="text"
                      required
                      value={schoolCodeInput}
                      onChange={e => setSchoolCodeInput(e.target.value)}
                      placeholder="e.g. greenfield-academy"
                      className="w-full rounded-lg border border-white/15 bg-[#1d2738] px-4 py-3 text-sm text-white placeholder-slate-400 focus:border-[#10b981] focus:outline-none focus:ring-2 focus:ring-[#10b981]/25"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="email"
                      className="mb-1.5 block text-xs font-medium text-slate-200"
                    >
                      Email Address
                    </label>
                    <input
                      id="email"
                      type="email"
                      required
                      value={emailInput}
                      onChange={e => setEmailInput(e.target.value)}
                      placeholder="name@yourschool.edu.ng"
                      className="w-full rounded-lg border border-white/15 bg-[#1d2738] px-4 py-3 text-sm text-white placeholder-slate-400 focus:border-[#10b981] focus:outline-none focus:ring-2 focus:ring-[#10b981]/25"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="password"
                      className="mb-1.5 block text-xs font-medium text-slate-200"
                    >
                      Password
                    </label>
                    <input
                      id="password"
                      type="password"
                      required
                      value={passwordInput}
                      onChange={e => setPasswordInput(e.target.value)}
                      placeholder="••••••••"
                      className="w-full rounded-lg border border-white/15 bg-[#1d2738] px-4 py-3 text-sm text-white placeholder-slate-400 focus:border-[#10b981] focus:outline-none focus:ring-2 focus:ring-[#10b981]/25"
                    />
                  </div>

                  <button
                    type="submit"
                    disabled={isAuthenticating}
                    className="mt-2 w-full rounded-lg bg-[#15b981] py-3.5 text-sm font-semibold text-white shadow-[0_0_26px_rgba(16,185,129,0.42)] transition hover:bg-[#059669] disabled:opacity-60"
                  >
                    {isAuthenticating ? 'Signing In...' : 'Sign In to Your School →'}
                  </button>

                  {loginError && (
                    <p
                      id="login-status"
                      role="alert"
                      className="text-xs leading-relaxed text-rose-300"
                    >
                      {loginError}
                    </p>
                  )}
                </form>

                <div className="mt-6 text-center text-xs text-slate-400">
                  <p>First time here or using Google Sign-In?</p>
                  <button
                    type="button"
                    onClick={() => openSchoolSignInPortal(schoolCodeInput.trim() || undefined)}
                    className="mt-1 inline-block font-semibold text-[#34d399] transition hover:text-emerald-200 hover:underline"
                  >
                    Open School Access Portal
                  </button>
                </div>
              </div>
            </aside>
          </div>
        </section>

        {/* 6 Core Areas (Simple Cards) */}
        <section id="features" className="border-b border-white/10 bg-[#0f172a]/40 py-20">
          <div className="mx-auto max-w-6xl px-5">
            <div className="mx-auto max-w-2xl text-center">
              <p className="text-xs font-semibold uppercase tracking-widest text-[#34d399]">
                Everything Included
              </p>
              <h2 className="mt-2 text-3xl font-bold tracking-tight text-white sm:text-4xl">
                Every daily school task, connected
              </h2>
              <p className="mt-3 text-slate-400">
                Turn on only the tools your school needs—from day schools to full boarding
                colleges.
              </p>
            </div>

            <div className="mt-12 grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
              <div className="rounded-2xl border border-white/10 bg-[#0f172a] p-6">
                <h3 className="text-lg font-bold text-white">Academics &amp; Exams</h3>
                <p className="mt-2 text-sm leading-relaxed text-slate-400">
                  NERDC-aligned lesson notes with HOD approvals, question banks, computer-based
                  exams, and automatic report cards.
                </p>
              </div>

              <div className="rounded-2xl border border-white/10 bg-[#0f172a] p-6">
                <h3 className="text-lg font-bold text-white">Admissions &amp; Staff</h3>
                <p className="mt-2 text-sm leading-relaxed text-slate-400">
                  Student enrollment, class arms, parent records, staff directories, and simple
                  leadership approvals in one place.
                </p>
              </div>

              <div className="rounded-2xl border border-white/10 bg-[#0f172a] p-6">
                <h3 className="text-lg font-bold text-white">Fees &amp; Bursary</h3>
                <p className="mt-2 text-sm leading-relaxed text-slate-400">
                  Set term fee schedules, track payments, and keep clear financial records with
                  Principal and Proprietor sign-off.
                </p>
              </div>

              <div className="rounded-2xl border border-white/10 bg-[#0f172a] p-6">
                <h3 className="text-lg font-bold text-white">Campus &amp; Safety</h3>
                <p className="mt-2 text-sm leading-relaxed text-slate-400">
                  Daily attendance, verified guardian pickup logs, boarding hostels, exeat passes,
                  school transport, and digital library.
                </p>
              </div>

              <div className="rounded-2xl border border-white/10 bg-[#0f172a] p-6">
                <h3 className="text-lg font-bold text-white">Parent Updates</h3>
                <p className="mt-2 text-sm leading-relaxed text-slate-400">
                  Give parents a private view of their own child’s attendance, grades, and
                  fees—plus SMS and WhatsApp alerts.
                </p>
              </div>

              <div className="rounded-2xl border border-white/10 bg-[#0f172a] p-6">
                <h3 className="text-lg font-bold text-white">Reports &amp; Insights</h3>
                <p className="mt-2 text-sm leading-relaxed text-slate-400">
                  Live dashboards showing class performance, syllabus progress, and a tamper-proof
                  history of every important change.
                </p>
              </div>
            </div>
          </div>
        </section>

        {/* Interactive Product Demo */}
        <section id="demo" className="border-b border-white/10 py-20">
          <div className="mx-auto max-w-6xl px-5">
            <div className="max-w-2xl">
              <p className="text-xs font-semibold uppercase tracking-widest text-[#34d399]">
                Interactive Tour
              </p>
              <h2 className="mt-2 text-3xl font-bold tracking-tight text-white sm:text-4xl">
                See how it works day to day
              </h2>
              <p className="mt-3 text-slate-400">
                Click any area below to preview the workflow. No live school data is shown.
              </p>
            </div>

            <div className="mt-10 grid gap-6 lg:grid-cols-12">
              {/* Tabs */}
              <div className="grid gap-2 lg:col-span-4" role="tablist">
                {DEMO_TABS.map(tab => {
                  const active = tab.id === activeDemoTab;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => setActiveDemoTab(tab.id)}
                      className={
                        active
                          ? 'rounded-xl border border-[#10b981]/50 bg-[#059669]/15 px-4 py-3.5 text-left text-sm font-semibold text-emerald-300 transition'
                          : 'rounded-xl border border-white/10 bg-[#0f172a] px-4 py-3.5 text-left text-sm font-semibold text-slate-300 transition hover:border-white/20'
                      }
                    >
                      {tab.label}
                    </button>
                  );
                })}
              </div>

              {/* Panel */}
              <div
                id="demo-panel"
                role="tabpanel"
                className="rounded-2xl border border-white/10 bg-[#0f172a] p-6 sm:p-8 lg:col-span-8"
              >
                <div className="inline-block rounded-full bg-[#10b981]/15 px-3 py-1 text-xs font-medium text-emerald-300">
                  {activeDemo.badge}
                </div>
                <h3 className="mt-3 text-2xl font-bold text-white">{activeDemo.title}</h3>
                <p className="mt-2 text-sm leading-relaxed text-slate-300">{activeDemo.desc}</p>
                <ol className="mt-5 space-y-3 text-sm text-slate-300">
                  {activeDemo.steps.map((step, index) => (
                    <li key={step} className="flex gap-3">
                      <span className="font-bold text-[#34d399]">{index + 1}.</span> {step}
                    </li>
                  ))}
                </ol>
                <p className="mt-6 rounded-lg border border-white/10 bg-[#020617] p-3 text-xs text-slate-400">
                  Note: {activeDemo.note}
                </p>
              </div>
            </div>
          </div>
        </section>

        {/* Safety & Roles */}
        <section id="security" className="border-b border-white/10 bg-[#0f172a]/40 py-20">
          <div className="mx-auto grid max-w-6xl items-center gap-12 px-5 lg:grid-cols-2">
            <div>
              <p className="text-xs font-semibold uppercase tracking-widest text-[#34d399]">
                Privacy &amp; Control
              </p>
              <h2 className="mt-2 text-3xl font-bold tracking-tight text-white sm:text-4xl">
                Everyone sees only what they should
              </h2>
              <p className="mt-4 leading-relaxed text-slate-400">
                Permissions are enforced strictly on our servers. A bursar cannot edit grades, a
                teacher only sees assigned classes, and a parent only sees their own child.
              </p>
              <div className="mt-6 inline-flex items-center gap-2 rounded-lg border border-[#10b981]/30 bg-[#10b981]/10 px-3.5 py-2 text-xs font-semibold text-emerald-300">
                NDPR &amp; FERPA Privacy Aligned
              </div>
            </div>

            <div className="space-y-3 rounded-2xl border border-white/10 bg-[#0f172a] p-6">
              <div className="flex flex-col justify-between gap-1 rounded-xl bg-[#020617] p-4 sm:flex-row sm:items-center">
                <strong className="text-sm text-white">Proprietor &amp; Principal</strong>
                <span className="text-xs font-medium text-[#34d399]">
                  Full Oversight &amp; Approvals
                </span>
              </div>
              <div className="flex flex-col justify-between gap-1 rounded-xl bg-[#020617] p-4 sm:flex-row sm:items-center">
                <strong className="text-sm text-white">Teacher / HOD</strong>
                <span className="text-xs font-medium text-[#34d399]">
                  Assigned Classes &amp; Grades
                </span>
              </div>
              <div className="flex flex-col justify-between gap-1 rounded-xl bg-[#020617] p-4 sm:flex-row sm:items-center">
                <strong className="text-sm text-white">Bursar / Accounts</strong>
                <span className="text-xs font-medium text-[#34d399]">
                  Fees &amp; Billing (No Grade Edits)
                </span>
              </div>
              <div className="flex flex-col justify-between gap-1 rounded-xl bg-[#020617] p-4 sm:flex-row sm:items-center">
                <strong className="text-sm text-white">Parents &amp; Students</strong>
                <span className="text-xs font-medium text-[#34d399]">
                  Own Child / Own Records Only
                </span>
              </div>
            </div>
          </div>
        </section>

        {/* FAQ */}
        <section id="faq" className="border-b border-white/10 py-20">
          <div className="mx-auto max-w-3xl px-5">
            <div className="text-center">
              <p className="text-xs font-semibold uppercase tracking-widest text-[#34d399]">FAQ</p>
              <h2 className="mt-2 text-3xl font-bold tracking-tight text-white">
                Common Questions
              </h2>
            </div>

            <div className="mt-10 space-y-3">
              <details className="group rounded-xl border border-white/10 bg-[#0f172a] p-5" open>
                <summary className="flex cursor-pointer list-none items-center justify-between font-semibold text-white">
                  How is Curriculum Flow different from Curriculum Server?
                  <svg
                    className="h-5 w-5 text-[#34d399] transition-transform group-open:rotate-180"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    viewBox="0 0 24 24"
                  >
                    <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
                  </svg>
                </summary>
                <p className="mt-3 text-sm leading-relaxed text-slate-400">
                  <strong>Curriculum Server</strong> is where your school registers, chooses a
                  plan, and gets set up. <strong>Curriculum Flow</strong> is the day-to-day school
                  workspace where your staff, students, and parents actually work on your own
                  private web address.
                </p>
              </details>

              <details className="group rounded-xl border border-white/10 bg-[#0f172a] p-5">
                <summary className="flex cursor-pointer list-none items-center justify-between font-semibold text-white">
                  Does it work if our school internet is slow or goes out?
                  <svg
                    className="h-5 w-5 text-[#34d399] transition-transform group-open:rotate-180"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    viewBox="0 0 24 24"
                  >
                    <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
                  </svg>
                </summary>
                <p className="mt-3 text-sm leading-relaxed text-slate-400">
                  Yes. It saves eligible work locally and automatically syncs everything safely
                  once your connection comes back.
                </p>
              </details>

              <details className="group rounded-xl border border-white/10 bg-[#0f172a] p-5">
                <summary className="flex cursor-pointer list-none items-center justify-between font-semibold text-white">
                  Are online payments, SMS alerts, and biometrics included?
                  <svg
                    className="h-5 w-5 text-[#34d399] transition-transform group-open:rotate-180"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    viewBox="0 0 24 24"
                  >
                    <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
                  </svg>
                </summary>
                <p className="mt-3 text-sm leading-relaxed text-slate-400">
                  Yes—they are built right in. Online payments (Paystack, OPay, Flutterwave) turn
                  on once your school bank account is verified. SMS/WhatsApp alerts and
                  biometric/ID scanners can be activated anytime your school is ready.
                </p>
              </details>

              <details className="group rounded-xl border border-white/10 bg-[#0f172a] p-5">
                <summary className="flex cursor-pointer list-none items-center justify-between font-semibold text-white">
                  How do we get started?
                  <svg
                    className="h-5 w-5 text-[#34d399] transition-transform group-open:rotate-180"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    viewBox="0 0 24 24"
                  >
                    <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
                  </svg>
                </summary>
                <p className="mt-3 text-sm leading-relaxed text-slate-400">
                  Click <strong>Onboard Your School</strong> to submit your school details on
                  Curriculum Server. Once approved, your school administrator receives a secure
                  link to launch your private workspace.
                </p>
              </details>
            </div>
          </div>
        </section>

        {/* Closing CTA */}
        <section className="bg-[#0f172a]/40 py-20">
          <div className="mx-auto max-w-2xl px-5 text-center">
            <h2 className="text-3xl font-bold tracking-tight text-white sm:text-4xl">
              Ready to bring your whole school together?
            </h2>
            <p className="mt-3 text-slate-400">
              Start onboarding through Curriculum Server or sign in to your school portal.
            </p>
            <div className="mt-8 flex flex-wrap items-center justify-center gap-3.5">
              <button
                type="button"
                data-canonical-destination={CANONICAL_LANDING_URLS.SERVER}
                onClick={handleStartOnboarding}
                className="rounded-xl bg-[#059669] px-7 py-3.5 text-sm font-semibold text-white shadow-lg shadow-[#059669]/25 transition hover:bg-[#10b981]"
              >
                Onboard Your School &rarr;
              </button>
              <button
                type="button"
                onClick={() => openSchoolSignInPortal()}
                className="rounded-xl border border-white/15 bg-white/5 px-7 py-3.5 text-sm font-semibold text-slate-200 transition hover:bg-white/10"
              >
                School Sign In
              </button>
            </div>
          </div>
        </section>
      </main>

      <LandingFooter
        variant="curriculum_flow"
        footer={footer}
        canEditFooter={false}
        onSwitchToServer={onSwitchToServer}
        onOpenSchoolSignIn={() => openSchoolSignInPortal()}
        onOpenUniversalOnboarding={handleStartOnboarding}
      />
    </div>
  );
};

export default CurriculumFlowPublicHome;
