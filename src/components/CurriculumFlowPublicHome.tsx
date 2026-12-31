import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  ArrowUpRight,
  BookOpen,
  Building2,
  Bus,
  CheckCircle2,
  CreditCard,
  FileText,
  GraduationCap,
  Lock,
  LogIn,
  Mail,
  Menu,
  MessageSquare,
  Mic,
  NotebookPen,
  Send,
  ShieldCheck,
  Sparkles,
  Users,
  WifiOff,
  X
} from 'lucide-react';
import { LandingFooter } from './LandingFooter';
import { createDefaultLandingFooter } from '../data/homepageTemplatesData';
import {
  createDefaultCentralWebsiteConfig,
  DEFAULT_CENTRAL_HERO_IMAGES
} from '../data/centralWebsiteDefaults';
import {
  CANONICAL_LANDING_URLS,
  setActiveApplication
} from '../services/domainRouter';
import { homepageClient } from '../services/homepageClient';
import { unifiedApiClient } from '../services/unifiedApiClient';
import type {
  CentralWebsiteConfiguration,
  FooterEditableFields
} from '../types/homepageEngine';
import type { SchoolInstitutionalIdentity } from '../../packages/shared-types/src/apiContracts';

export interface CurriculumFlowPublicHomeProps {
  onEnterSchoolWorkspace: () => void;
  onOpenSchoolSignIn?: (initialTenantId?: string) => void;
  onOpenTeachersSuiteAuth?: (initialMode?: 'login' | 'register') => void;
  onSelectRoleLogin?: () => void;
  onAuthenticatedSchool?: (session: SchoolInstitutionalIdentity) => void;
  onOpenUniversalOnboarding?: () => void;
  onSwitchToServer?: () => void;
  initialFooter?: FooterEditableFields;
  websiteConfigOverride?: CentralWebsiteConfiguration | null;
  overrideConfig?: CentralWebsiteConfiguration | null;
}

type DemoTabKey = 'teachers_suite' | 'academics' | 'admissions' | 'fees' | 'operations' | 'parents';

interface DemoTabConfig {
  id: DemoTabKey;
  label: string;
  title: string;
  summary: string;
  highlights: string[];
  previewHeader: string;
  previewBadge: string;
  previewRows: { left: string; middle: string; right: string; tone: 'emerald' | 'amber' | 'sky' }[];
}

const DEMO_TABS: DemoTabConfig[] = [
  {
    id: 'teachers_suite',
    label: 'Teachers Suite',
    title: 'Private educator studio connected straight to assigned classes',
    summary:
      'Draft NERDC 2026 lesson notes, voice-assisted lecture guides, and homework privately in your portable Teachers Suite—then publish verified student handouts directly to your classes.',
    highlights: [
      'Curriculum-grounded weekly lesson notes and teaching guides',
      'Voice-assisted drafting and private educator document library',
      'One-click verified handout and homework publishing to assigned classes',
      'Portable teacher account stays private to the educator across schools'
    ],
    previewHeader: 'Teachers Suite — Personal Preparation & Publishing',
    previewBadge: 'Private Studio · Synced',
    previewRows: [
      { left: 'JSS 2 Basic Science · Week 6 Lesson Note', middle: 'NERDC 2026 Grounded', right: 'Draft Saved', tone: 'emerald' },
      { left: 'SS 1 Mathematics · Quadratic Equations Handout', middle: 'Published to SS 1A & 1B', right: 'Live for Students', tone: 'sky' },
      { left: 'JSS 3 Civic Education · Weekend Homework', middle: '28 of 32 Submitted', right: 'Ready to Mark', tone: 'amber' }
    ]
  },
  {
    id: 'academics',
    label: 'Academics & Exams',
    title: 'From lesson plans to final report cards, all in one flow',
    summary:
      'Teachers submit weekly lesson notes, Heads of Department approve them, attendance takes seconds, and termly broadsheets calculate automatically.',
    highlights: [
      'NERDC 2026 subject & scheme-of-work tracking',
      'One-click class attendance with offline support',
      'Computer-based testing (CBT) and continuous assessment',
      'Automated report cards with QR verification'
    ],
    previewHeader: 'JSS 2A — Term 2 Academic Overview',
    previewBadge: 'Offline Ready',
    previewRows: [
      { left: 'Mathematics · Week 6 Lesson Note', middle: 'Mrs. A. Okonkwo', right: 'HOD Approved', tone: 'emerald' },
      { left: 'Basic Science · CBT Quiz 2', middle: '34 / 36 Completed', right: 'Auto-Graded', tone: 'sky' },
      { left: 'English Studies · Daily Attendance', middle: '35 Present · 1 Excused', right: 'Synced', tone: 'emerald' }
    ]
  },
  {
    id: 'admissions',
    label: 'Admissions & Staff',
    title: 'Organize student admissions, class arms, and staff records',
    summary:
      'Move prospective families smoothly from admission form to enrolled student profile while keeping verified guardian contacts and staff roles clear.',
    highlights: [
      'Digital admissions register and class arm assignment',
      'Verified parent-to-child account linking',
      'Teacher subject assignments and HOD oversight',
      'Clear leadership approval logs for every major change'
    ],
    previewHeader: 'Admissions & Staff Directory',
    previewBadge: 'Role Protected',
    previewRows: [
      { left: 'New Term Admissions Batch', middle: '42 Verified Profiles', right: 'Enrolled', tone: 'emerald' },
      { left: 'Parent-Student Links', middle: '100% Guardian Verified', right: 'Active', tone: 'sky' },
      { left: 'Teaching Staff Roster', middle: '28 Educators · 6 HODs', right: 'Teachers Suite Linked', tone: 'emerald' }
    ]
  },
  {
    id: 'fees',
    label: 'Fees & Bursary',
    title: 'Clear fee schedules, digital receipts, and verified payouts',
    summary:
      'Set termly tuition bills by class, track part-payments, and offer optional online fee payments with Paystack, OPay, and Flutterwave once verified.',
    highlights: [
      'Class-level term fee schedules and sibling billing',
      'Instant digital receipts for parents and bursars',
      'Real-time balance reconciliation and audit history',
      'Optional online payments settled to verified school accounts'
    ],
    previewHeader: 'Bursary — Term 2 Fee Collection',
    previewBadge: 'Verified Settlement',
    previewRows: [
      { left: 'JSS 2 Tuition & Development Levy', middle: 'Receipt #INV-2048', right: 'Paid in Full', tone: 'emerald' },
      { left: 'SS 1 Lab & Exam Fee', middle: 'Part Payment Recorded', right: 'Balance Tracked', tone: 'amber' },
      { left: 'Parent Bank & Card Settlement', middle: 'Verified School Account', right: 'Reconciled', tone: 'sky' }
    ]
  },
  {
    id: 'operations',
    label: 'Campus Operations',
    title: 'Timetables, library, hostels, and school transport in sync',
    summary:
      'Coordinate daily campus schedules, textbook lending, boarding allocations, and bus routes without losing track on paper sheets.',
    highlights: [
      'Conflict-free class and teacher timetables',
      'Library book issue, return, and overdue alerts',
      'Boarding hostel room assignments and roll calls',
      'School bus routes and pickup coordination'
    ],
    previewHeader: 'Daily Campus Operations Board',
    previewBadge: 'Live Schedule',
    previewRows: [
      { left: 'Term 2 Master Timetable', middle: '18 Class Arms', right: 'Published', tone: 'emerald' },
      { left: 'Campus Library Circulation', middle: '124 Books Issued', right: '4 Due Today', tone: 'amber' },
      { left: 'Route B Morning School Bus', middle: '22 Students Checked In', right: 'Arrived', tone: 'sky' }
    ]
  },
  {
    id: 'parents',
    label: 'Parent & Student Portal',
    title: 'Keep families informed with published handouts, grades & alerts',
    summary:
      'Parents and students sign in to view verified teacher handouts, homework due dates, attendance updates, report cards, and fee receipts privately.',
    highlights: [
      'Instant access to verified teacher handouts from Teachers Suite',
      'Homework reminders and termly report card downloads',
      'Daily attendance notices and school announcements',
      'Optional SMS and WhatsApp alerts for urgent notices'
    ],
    previewHeader: 'Family Portal — Guardian View',
    previewBadge: 'Private Access',
    previewRows: [
      { left: 'SS 1 Mathematics Handout (Teachers Suite)', middle: 'Posted by Mr. D. Bello', right: 'Download PDF', tone: 'sky' },
      { left: 'Morning Attendance Alert', middle: 'Checked in 7:48 AM', right: 'Present', tone: 'emerald' },
      { left: 'Term 2 Fee Receipt', middle: 'Verified by Bursary', right: 'Available', tone: 'emerald' }
    ]
  }
];

function getFeatureCardIcon(id: string, title: string) {
  const lower = `${id} ${title}`.toLowerCase();
  if (lower.includes('teacher')) return <NotebookPen className="h-5 w-5" />;
  if (lower.includes('academic') || lower.includes('exam')) return <GraduationCap className="h-5 w-5" />;
  if (lower.includes('admission') || lower.includes('staff')) return <Users className="h-5 w-5" />;
  if (lower.includes('fee') || lower.includes('bursary') || lower.includes('finance')) return <CreditCard className="h-5 w-5" />;
  if (lower.includes('operation') || lower.includes('transport') || lower.includes('campus')) return <Bus className="h-5 w-5" />;
  return <MessageSquare className="h-5 w-5" />;
}

function getTrustIcon(idx: number) {
  if (idx === 0) return <BookOpen className="h-5 w-5 text-[#1fe374]" />;
  if (idx === 1) return <WifiOff className="h-5 w-5 text-[#1fe374]" />;
  return <ShieldCheck className="h-5 w-5 text-[#1fe374]" />;
}

export const CurriculumFlowPublicHome: React.FC<CurriculumFlowPublicHomeProps> = ({
  onEnterSchoolWorkspace,
  onOpenSchoolSignIn,
  onOpenTeachersSuiteAuth,
  onSelectRoleLogin,
  onAuthenticatedSchool,
  onSwitchToServer,
  initialFooter,
  websiteConfigOverride = null,
  overrideConfig = null
}) => {
  const effectiveOverride = websiteConfigOverride ?? overrideConfig;
  const defaultConfig = useMemo(() => createDefaultCentralWebsiteConfig('curriculum_flow'), []);
  const [centralConfig, setCentralConfig] = useState<CentralWebsiteConfiguration>(
    effectiveOverride || defaultConfig
  );
  const [footer, setFooter] = useState<FooterEditableFields>(
    initialFooter || effectiveOverride?.footer || createDefaultLandingFooter('curriculum_flow')
  );
  const [activeDemoTab, setActiveDemoTab] = useState<DemoTabKey>('teachers_suite');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [heroImageError, setHeroImageError] = useState(false);

  // Direct school sign-in form state
  const [schoolCode, setSchoolCode] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [signInBusy, setSignInBusy] = useState(false);
  const [signInError, setSignInError] = useState<string | null>(null);

  useEffect(() => {
    if (effectiveOverride) {
      setCentralConfig(effectiveOverride);
      setFooter(initialFooter || effectiveOverride.footer || createDefaultLandingFooter('curriculum_flow'));
      setHeroImageError(false);
      return;
    }

    let cancelled = false;
    (async () => {
      try {
        const cfg = await homepageClient.getPublicCentralWebsite('curriculum_flow');
        if (!cancelled && cfg) {
          setCentralConfig(cfg);
          if (cfg.footer && !initialFooter) {
            setFooter(cfg.footer);
          }
          setHeroImageError(false);
        }
      } catch {
        // Fallback to local default central website configuration.
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [effectiveOverride, initialFooter]);

  const handleStartOnboarding = () => {
    if (onSwitchToServer) {
      onSwitchToServer();
      return;
    }
    setActiveApplication('curriculum_server');
  };

  const handleOpenSchoolPortal = () => {
    if (onOpenSchoolSignIn) {
      onOpenSchoolSignIn(schoolCode.trim() || undefined);
      return;
    }
    if (onSelectRoleLogin) {
      onSelectRoleLogin();
      return;
    }
    onEnterSchoolWorkspace();
  };

  const handleOpenTeachersSuiteAuth = (initialMode: 'login' | 'register' = 'login') => {
    if (onOpenTeachersSuiteAuth) {
      onOpenTeachersSuiteAuth(initialMode);
      return;
    }
    if (typeof window !== 'undefined') {
      window.location.hash =
        initialMode === 'register' ? '#/teachers-suite-register' : '#/teachers-suite-auth';
    }
  };

  const handleDirectSchoolSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanEmail = email.trim().toLowerCase();
    const cleanCode = schoolCode.trim();
    if (!cleanEmail || !password) {
      setSignInError('Please enter your email address and password to sign in.');
      return;
    }
    if (!cleanCode) {
      handleOpenSchoolPortal();
      return;
    }
    setSignInBusy(true);
    setSignInError(null);
    try {
      const response = await unifiedApiClient.loginSchoolAdministrator(
        cleanCode,
        cleanEmail,
        password
      );
      if ('mfaRequired' in response && response.mfaRequired) {
        handleOpenSchoolPortal();
        return;
      }
      if ('token' in response && response.token) {
        if (onAuthenticatedSchool) {
          const verifiedIdentity = await unifiedApiClient.getMySchool();
          onAuthenticatedSchool(verifiedIdentity);
        } else {
          onEnterSchoolWorkspace();
        }
        return;
      }
      setSignInError('Unable to sign in with those credentials. Please check your details or open the School Access Portal.');
    } catch (err: unknown) {
      const msg =
        err instanceof Error && err.message
          ? err.message
          : 'Sign-in failed. Please verify your school code, email, and password.';
      setSignInError(msg);
    } finally {
      setSignInBusy(false);
    }
  };

  const headerConfig = centralConfig.header || defaultConfig.header;
  const heroConfig = centralConfig.hero || defaultConfig.hero;
  const navLinks =
    headerConfig.navLinks && headerConfig.navLinks.length > 0
      ? headerConfig.navLinks
      : defaultConfig.header.navLinks;
  const trustHighlights =
    heroConfig.trustHighlights && heroConfig.trustHighlights.length > 0
      ? heroConfig.trustHighlights
      : defaultConfig.hero.trustHighlights;

  const featureSection =
    centralConfig.sections.find((s) => s.type === 'feature_categories' && s.enabled) ||
    defaultConfig.sections.find((s) => s.type === 'feature_categories')!;
  const demoSection =
    centralConfig.sections.find((s) => s.type === 'product_demo' && s.enabled) ||
    defaultConfig.sections.find((s) => s.type === 'product_demo')!;
  const audienceSection =
    centralConfig.sections.find((s) => s.type === 'target_audiences' && s.enabled) ||
    defaultConfig.sections.find((s) => s.type === 'target_audiences')!;
  const faqSection =
    centralConfig.sections.find((s) => s.type === 'faq' && s.enabled) ||
    defaultConfig.sections.find((s) => s.type === 'faq')!;
  const closingSection =
    centralConfig.sections.find((s) => s.type === 'subscription_cta' && s.enabled) ||
    defaultConfig.sections.find((s) => s.type === 'subscription_cta')!;

  const featureItems =
    featureSection.items && featureSection.items.length > 0
      ? featureSection.items
      : defaultConfig.sections.find((s) => s.type === 'feature_categories')!.items;
  const audienceItems =
    audienceSection.items && audienceSection.items.length > 0
      ? audienceSection.items
      : defaultConfig.sections.find((s) => s.type === 'target_audiences')!.items;
  const faqItems =
    faqSection.items && faqSection.items.length > 0
      ? faqSection.items
      : defaultConfig.sections.find((s) => s.type === 'faq')!.items;

  const activeHeroImage =
    !heroImageError && (heroConfig.heroImageUrl || DEFAULT_CENTRAL_HERO_IMAGES.curriculum_flow)
      ? heroConfig.heroImageUrl || DEFAULT_CENTRAL_HERO_IMAGES.curriculum_flow
      : null;

  const currentDemo = DEMO_TABS.find((t) => t.id === activeDemoTab) || DEMO_TABS[0];

  const brandWords = (headerConfig.brandLabel || 'Curriculum Flow').trim().split(/\s+/);
  const brandLeading = brandWords.length > 1 ? brandWords.slice(0, -1).join(' ') : headerConfig.brandLabel;
  const brandTrailing = brandWords.length > 1 ? brandWords[brandWords.length - 1] : '';

  return (
    <div id="top" className="min-h-screen w-full bg-white text-slate-900 font-sans antialiased selection:bg-[#1fe374]/25 selection:text-emerald-950">
      {/* Top Navigation Bar */}
      <header className="sticky top-0 z-40 border-b border-[#1fe374]/20 bg-[#020b14]/92 backdrop-blur-md">
        <div className="mx-auto flex max-w-7xl items-center justify-between gap-4 px-5 py-3.5 sm:px-6 lg:px-8">
          <a href="#top" className="flex items-center gap-2.5 focus:outline-none">
            {centralConfig.logoUrl ? (
              <img
                src={centralConfig.logoUrl}
                alt={headerConfig.brandLabel || 'Curriculum Flow'}
                referrerPolicy="no-referrer"
                className="h-9 w-9 rounded-lg object-contain"
              />
            ) : (
              <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-[#1fe374]/15 text-[#1fe374] ring-1 ring-[#1fe374]/35">
                <GraduationCap className="h-5 w-5" />
              </span>
            )}
            <span className="text-lg font-extrabold tracking-tight text-white">
              {brandLeading}{' '}
              {brandTrailing && <span className="text-[#1fe374]">{brandTrailing}</span>}
            </span>
          </a>

          <nav aria-label="Primary" className="hidden items-center gap-7 lg:flex">
            {navLinks.map((link) => (
              <a
                key={link.id}
                href={link.href}
                className="text-sm font-medium text-slate-200 transition hover:text-[#1fe374]"
              >
                {link.label}
              </a>
            ))}
          </nav>

          <div className="hidden items-center gap-3 md:flex">
            <button
              type="button"
              data-canonical-destination={CANONICAL_LANDING_URLS.SERVER}
              onClick={handleStartOnboarding}
              className="inline-flex items-center gap-1.5 rounded-full border border-[#1fe374]/45 bg-[#041b1b]/80 px-4 py-2 text-xs font-semibold text-white transition hover:border-[#1fe374] hover:bg-[#062925]"
            >
              <span>{headerConfig.secondaryCtaLabel || 'Curriculum Server ↗'}</span>
            </button>
            <button
              type="button"
              data-canonical-destination={CANONICAL_LANDING_URLS.SERVER}
              onClick={handleStartOnboarding}
              className="inline-flex items-center gap-1.5 rounded-full bg-[#1fe374] px-5 py-2 text-xs font-bold text-[#02120b] shadow-[0_0_24px_-4px_rgba(31,227,116,0.65)] transition hover:bg-[#3bf08a]"
            >
              <span>{headerConfig.primaryCtaLabel || 'Onboard School'}</span>
            </button>
          </div>

          <button
            type="button"
            onClick={() => setMobileMenuOpen((prev) => !prev)}
            aria-label="Toggle navigation menu"
            className="inline-flex items-center justify-center rounded-lg border border-white/15 bg-white/5 p-2 text-slate-200 lg:hidden"
          >
            {mobileMenuOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
          </button>
        </div>

        {mobileMenuOpen && (
          <div className="border-t border-white/10 bg-[#03111c] px-5 py-4 lg:hidden">
            <div className="flex flex-col gap-3">
              {navLinks.map((link) => (
                <a
                  key={link.id}
                  href={link.href}
                  onClick={() => setMobileMenuOpen(false)}
                  className="text-sm font-medium text-slate-200 hover:text-[#1fe374]"
                >
                  {link.label}
                </a>
              ))}
              <div className="mt-2 flex flex-col gap-2.5 border-t border-white/10 pt-3">
                <button
                  type="button"
                  data-canonical-destination={CANONICAL_LANDING_URLS.SERVER}
                  onClick={() => {
                    setMobileMenuOpen(false);
                    handleStartOnboarding();
                  }}
                  className="rounded-full border border-[#1fe374]/45 bg-[#041b1b]/80 px-4 py-2 text-center text-xs font-semibold text-white"
                >
                  {headerConfig.secondaryCtaLabel || 'Curriculum Server ↗'}
                </button>
                <button
                  type="button"
                  data-canonical-destination={CANONICAL_LANDING_URLS.SERVER}
                  onClick={() => {
                    setMobileMenuOpen(false);
                    handleStartOnboarding();
                  }}
                  className="rounded-full bg-[#1fe374] px-4 py-2 text-center text-xs font-bold text-[#02120b]"
                >
                  {headerConfig.primaryCtaLabel || 'Onboard School'}
                </button>
                <a
                  href="#portal-login"
                  onClick={() => setMobileMenuOpen(false)}
                  className="rounded-full border border-[#1fe374]/40 px-4 py-2 text-center text-xs font-semibold text-emerald-200"
                >
                  School Portal Sign In
                </a>
                <button
                  type="button"
                  onClick={() => {
                    setMobileMenuOpen(false);
                    handleOpenTeachersSuiteAuth('login');
                  }}
                  className="rounded-full border border-white/20 bg-white/5 px-4 py-2 text-center text-xs font-semibold text-slate-100"
                >
                  Independent Teachers Suite Sign In
                </button>
              </div>
            </div>
          </div>
        )}
      </header>

      <main>
        {/* Hero Section: Deep Emerald Midnight + Classroom Photograph + School Portal Sign In */}
        <section className="relative overflow-hidden bg-[#020b14] text-white">
          {/* Background Classroom Visual blended seamlessly into the dark emerald hero */}
          <div className="pointer-events-none absolute inset-0">
            {activeHeroImage && (
              <img
                src={activeHeroImage}
                alt="Teacher guiding students on a classroom tablet with Curriculum Flow"
                referrerPolicy="no-referrer"
                onError={() => setHeroImageError(true)}
                className="h-full w-full object-cover object-center opacity-85 lg:object-[56%_28%]"
              />
            )}
            {/* Smooth multi-directional dark-emerald scrims keeping left copy and right login card crisp while letting the center classroom photograph shine through */}
            <div className="absolute inset-0 bg-gradient-to-r from-[#020b14]/92 via-[#021219]/35 to-[#021716]/65" />
            <div className="absolute inset-0 bg-gradient-to-b from-[#020b14]/45 via-transparent to-[#021417]/80" />
            <div
              className="absolute -right-24 top-0 h-[460px] w-[460px] rounded-full opacity-35 blur-3xl"
              style={{ background: 'radial-gradient(circle, rgba(31,227,116,0.45) 0%, transparent 70%)' }}
            />

            {/* Subtle left emerald circuit-trace vector accent matching mockup */}
            <svg
              aria-hidden="true"
              className="absolute left-0 top-0 hidden h-full w-48 text-[#1fe374]/35 md:block"
              viewBox="0 0 200 560"
              fill="none"
            >
              <path d="M0 40H65L95 70H138" stroke="currentColor" strokeWidth="1.5" />
              <circle cx="142" cy="70" r="3.5" stroke="currentColor" strokeWidth="1.5" />
              <path d="M0 95H42L72 125H110" stroke="currentColor" strokeWidth="1.2" />
              <circle cx="114" cy="125" r="3" stroke="currentColor" strokeWidth="1.2" />
              <path d="M0 245H28L58 275V330L28 360H0" stroke="currentColor" strokeWidth="1.2" />
              <circle cx="58" cy="302" r="3" fill="currentColor" />
              <path d="M0 420H50L75 395" stroke="currentColor" strokeWidth="1.2" />
              <circle cx="78" cy="392" r="3" stroke="currentColor" strokeWidth="1.2" />
            </svg>
          </div>

          <div className="relative z-10 mx-auto max-w-7xl px-5 pb-24 pt-12 sm:px-6 lg:grid lg:grid-cols-12 lg:items-center lg:gap-10 lg:px-8 lg:pb-28 lg:pt-16">
            {/* Hero Left Copy Column */}
            <div className="lg:col-span-7 xl:col-span-7">
              <div className="inline-flex items-center gap-2 rounded-full border border-[#1fe374]/45 bg-[#04241c]/85 px-3.5 py-1.5 text-[11px] font-bold tracking-wider text-emerald-100 shadow-sm backdrop-blur-sm">
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[#1fe374]" />
                <span>{heroConfig.badgeText}</span>
              </div>

              <h1 className="mt-6 max-w-2xl text-4xl font-extrabold tracking-tight text-white sm:text-5xl lg:text-[56px] lg:leading-[1.06]">
                {heroConfig.headline}
              </h1>

              <p className="mt-5 max-w-xl text-base leading-relaxed text-slate-200/95 sm:text-lg">
                {heroConfig.subheadline}
              </p>

              {/* Hero CTAs */}
              <div className="mt-8 flex flex-wrap items-center gap-3.5">
                <button
                  type="button"
                  data-canonical-destination={CANONICAL_LANDING_URLS.SERVER}
                  onClick={handleStartOnboarding}
                  className="inline-flex items-center justify-center gap-2 rounded-full bg-[#1fe374] px-7 py-3.5 text-sm font-bold text-[#02120b] shadow-[0_0_28px_-4px_rgba(31,227,116,0.75)] transition hover:bg-[#3df08c] sm:text-base"
                >
                  <span>{heroConfig.primaryCtaLabel || 'Onboard Your School →'}</span>
                </button>
                <a
                  href="#demo"
                  className="inline-flex items-center justify-center gap-2 rounded-full border border-[#1fe374]/55 bg-[#03191d]/75 px-7 py-3.5 text-sm font-semibold text-white backdrop-blur-sm transition hover:border-[#1fe374] hover:bg-[#052626] sm:text-base"
                >
                  <span>{heroConfig.secondaryCtaLabel || 'Try Interactive Demo'}</span>
                </a>
              </div>

              {/* 3-Column Metrics Strip with Vertical Dividers */}
              <div className="mt-10 grid max-w-xl grid-cols-3 divide-x divide-emerald-300/20 rounded-2xl border border-white/10 bg-[#03121c]/65 py-4 backdrop-blur-md">
                {trustHighlights.slice(0, 3).map((item, idx) => (
                  <div key={`${item.label}-${idx}`} className="flex flex-col items-center px-3 text-center">
                    <div className="mb-1.5">{getTrustIcon(idx)}</div>
                    <div className="text-sm font-extrabold text-white sm:text-base">{item.label}</div>
                    <div className="mt-0.5 text-[11px] leading-snug text-slate-300 sm:text-xs">
                      {item.sublabel}
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Hero Right Column: School Portal Sign In Card */}
            <div id="portal-login" className="mt-12 lg:col-span-5 lg:mt-0 xl:col-span-5">
              <div className="mx-auto max-w-md rounded-2xl border border-[#1fe374]/55 bg-[#051521]/92 p-6 shadow-[0_0_50px_-10px_rgba(31,227,116,0.38)] backdrop-blur-xl sm:p-7">
                <div className="text-center">
                  <h2 className="text-xl font-extrabold tracking-tight text-white sm:text-2xl">
                    School Portal Sign In
                  </h2>
                  <p className="mt-1 text-xs text-slate-300 sm:text-sm">
                    For staff, students, and parents.
                  </p>
                </div>

                <form onSubmit={handleDirectSchoolSignIn} className="mt-6 space-y-3.5">
                  <div>
                    <label htmlFor="cf-school-code" className="sr-only">
                      School Code / ID
                    </label>
                    <div className="relative">
                      <Building2 className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                      <input
                        id="cf-school-code"
                        type="text"
                        value={schoolCode}
                        onChange={(e) => setSchoolCode(e.target.value)}
                        placeholder="School Code / ID"
                        className="w-full rounded-xl border border-slate-600/80 bg-[#0b1f2e]/90 py-3 pl-10 pr-4 text-sm text-white placeholder-slate-400 transition focus:border-[#1fe374] focus:outline-none focus:ring-1 focus:ring-[#1fe374]"
                      />
                    </div>
                  </div>

                  <div>
                    <label htmlFor="cf-email" className="sr-only">
                      Email Address
                    </label>
                    <div className="relative">
                      <Mail className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                      <input
                        id="cf-email"
                        type="email"
                        required
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        placeholder="Email Address"
                        className="w-full rounded-xl border border-slate-600/80 bg-[#0b1f2e]/90 py-3 pl-10 pr-4 text-sm text-white placeholder-slate-400 transition focus:border-[#1fe374] focus:outline-none focus:ring-1 focus:ring-[#1fe374]"
                      />
                    </div>
                  </div>

                  <div>
                    <label htmlFor="cf-password" className="sr-only">
                      Password
                    </label>
                    <div className="relative">
                      <Lock className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                      <input
                        id="cf-password"
                        type="password"
                        required
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        placeholder="Password"
                        className="w-full rounded-xl border border-slate-600/80 bg-[#0b1f2e]/90 py-3 pl-10 pr-4 text-sm text-white placeholder-slate-400 transition focus:border-[#1fe374] focus:outline-none focus:ring-1 focus:ring-[#1fe374]"
                      />
                    </div>
                  </div>

                  {signInError && (
                    <p
                      role="alert"
                      className="rounded-lg border border-rose-500/40 bg-rose-500/15 px-3 py-2 text-xs text-rose-200"
                    >
                      {signInError}
                    </p>
                  )}

                  <button
                    type="submit"
                    className="mt-1 inline-flex w-full items-center justify-center gap-2 rounded-xl bg-[#1fe374] px-5 py-3 text-sm font-bold text-[#02120b] shadow-[0_0_24px_-4px_rgba(31,227,116,0.65)] transition hover:bg-[#3df08c]"
                  >
                    <LogIn className="h-4 w-4" />
                    <span>{signInBusy ? 'Signing In...' : 'Sign In to Your School'}</span>
                  </button>
                </form>

                <div className="my-4 flex items-center gap-3">
                  <span className="h-px flex-1 bg-slate-700/80" />
                  <span className="text-xs font-medium text-slate-400">or</span>
                  <span className="h-px flex-1 bg-slate-700/80" />
                </div>

                <div className="space-y-3 text-center">
                  <button
                    type="button"
                    onClick={handleOpenSchoolPortal}
                    className="text-sm font-semibold text-[#1fe374] underline decoration-[#1fe374]/60 underline-offset-4 transition hover:text-emerald-200"
                  >
                    Open School Access Portal
                  </button>

                  <div className="border-t border-white/10 pt-3">
                    <p className="text-[11px] text-slate-400">
                      Using a personal educator account without a school code?
                    </p>
                    <button
                      type="button"
                      onClick={() => handleOpenTeachersSuiteAuth('login')}
                      className="mt-1 inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-200 transition hover:text-[#1fe374]"
                    >
                      <NotebookPen className="h-3.5 w-3.5" />
                      <span>Independent Teachers Suite Sign In</span>
                      <ArrowRight className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* Sweeping Emerald Glowing Arc Transition into Crisp White Section */}
          <div className="pointer-events-none relative -mb-px h-14 w-full overflow-hidden sm:h-20">
            <svg
              aria-hidden="true"
              viewBox="0 0 1440 90"
              preserveAspectRatio="none"
              className="h-full w-full"
            >
              <defs>
                <linearGradient id="cfArcGlow" x1="0%" y1="0%" x2="100%" y2="0%">
                  <stop offset="0%" stopColor="#059669" stopOpacity="0.2" />
                  <stop offset="50%" stopColor="#1fe374" stopOpacity="0.95" />
                  <stop offset="100%" stopColor="#10b981" stopOpacity="0.25" />
                </linearGradient>
              </defs>
              <path
                d="M0,45 Q720,-20 1440,45 L1440,90 L0,90 Z"
                fill="#ffffff"
              />
              <path
                d="M0,45 Q720,-20 1440,45"
                fill="none"
                stroke="url(#cfArcGlow)"
                strokeWidth="3.5"
              />
            </svg>
          </div>
        </section>

        {/* Section 1: Everything Included — Clean Bright White Section */}
        <section id="features" className="bg-white pb-20 pt-8 sm:pb-24 sm:pt-12">
          <div className="mx-auto max-w-7xl px-5 sm:px-6 lg:px-8">
            <div className="mx-auto max-w-3xl text-center">
              <div className="inline-flex items-center gap-4">
                <span className="h-[2px] w-12 rounded-full bg-gradient-to-r from-transparent to-[#1fe374] sm:w-20" />
                <span className="text-base font-extrabold tracking-tight text-slate-900 sm:text-xl">
                  {featureSection.eyebrow || 'Everything Included'}
                </span>
                <span className="h-[2px] w-12 rounded-full bg-gradient-to-l from-transparent to-[#1fe374] sm:w-20" />
              </div>

              <h2 className="mt-2.5 text-3xl font-extrabold tracking-tight text-slate-950 sm:text-4xl">
                {featureSection.title || 'Every daily school task, connected'}
              </h2>
              {featureSection.subtitle && (
                <p className="mt-3 text-base leading-relaxed text-slate-600">
                  {featureSection.subtitle}
                </p>
              )}
            </div>

            <div className="mt-12 grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
              {featureItems.map((item) => {
                const isTeachersSuite =
                  item.id.toLowerCase().includes('teacher') ||
                  item.title.toLowerCase().includes('teacher');
                return (
                  <article
                    key={item.id}
                    className={
                      isTeachersSuite
                        ? 'group relative flex flex-col justify-between rounded-2xl border-2 border-emerald-500/70 bg-gradient-to-b from-emerald-50/85 to-white p-6 shadow-md shadow-emerald-900/5 transition hover:-translate-y-0.5 hover:shadow-lg'
                        : 'group relative flex flex-col justify-between rounded-2xl border border-slate-200 bg-slate-50/70 p-6 transition hover:-translate-y-0.5 hover:border-emerald-300 hover:bg-white hover:shadow-md'
                    }
                  >
                    <div>
                      <div className="flex items-start justify-between gap-3">
                        <span
                          className={
                            isTeachersSuite
                              ? 'flex h-11 w-11 items-center justify-center rounded-xl bg-emerald-600 text-white shadow-sm'
                              : 'flex h-11 w-11 items-center justify-center rounded-xl bg-emerald-100 text-emerald-700'
                          }
                        >
                          {getFeatureCardIcon(item.id, item.title)}
                        </span>
                        {item.badge && (
                          <span
                            className={
                              isTeachersSuite
                                ? 'rounded-full bg-emerald-600 px-2.5 py-1 text-[11px] font-bold text-white'
                                : 'rounded-full bg-emerald-100/90 px-2.5 py-1 text-[11px] font-semibold text-emerald-800'
                            }
                          >
                            {item.badge}
                          </span>
                        )}
                      </div>

                      <h3 className="mt-4 text-lg font-bold text-slate-950">{item.title}</h3>
                      {item.subtitle && (
                        <p className="mt-0.5 text-xs font-semibold uppercase tracking-wide text-emerald-700">
                          {item.subtitle}
                        </p>
                      )}
                      <p className="mt-2.5 text-sm leading-relaxed text-slate-600">
                        {item.description}
                      </p>
                    </div>

                    {isTeachersSuite && (
                      <div className="mt-5 pt-3 border-t border-emerald-200/80">
                        <a
                          href="#teachers-suite"
                          className="inline-flex items-center gap-1.5 text-xs font-bold text-emerald-700 transition hover:text-emerald-900"
                        >
                          <span>See how Teachers Suite connects</span>
                          <ArrowRight className="h-3.5 w-3.5" />
                        </a>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          </div>
        </section>

        {/* Section 2: Dedicated Teachers Suite Spotlight */}
        <section id="teachers-suite" className="relative overflow-hidden bg-[#03131c] py-20 text-white sm:py-24">
          <div
            className="pointer-events-none absolute right-0 top-1/2 h-96 w-96 -translate-y-1/2 rounded-full opacity-25 blur-3xl"
            style={{ background: 'radial-gradient(circle, rgba(31,227,116,0.5) 0%, transparent 70%)' }}
          />
          <div className="relative mx-auto max-w-7xl px-5 sm:px-6 lg:grid lg:grid-cols-12 lg:items-center lg:gap-12 lg:px-8">
            <div className="lg:col-span-6">
              <div className="inline-flex items-center gap-2 rounded-full border border-[#1fe374]/40 bg-[#052922] px-3.5 py-1 text-xs font-bold uppercase tracking-wider text-[#1fe374]">
                <Sparkles className="h-3.5 w-3.5" />
                <span>Integrated Teachers Suite</span>
              </div>
              <h2 className="mt-4 text-3xl font-extrabold tracking-tight text-white sm:text-4xl">
                A personal preparation studio for every educator—connected cleanly to class delivery.
              </h2>
              <p className="mt-4 text-base leading-relaxed text-slate-300">
                Teachers Suite gives every educator their own private, portable workspace for NERDC 2026 lesson notes, lecture guides, voice-assisted drafting, and assignments. Publish approved handouts straight to your Curriculum Flow classes while keeping personal drafts strictly private.
              </p>

              <div className="mt-7 space-y-4">
                <div className="flex items-start gap-3.5">
                  <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[#1fe374]/15 text-[#1fe374] ring-1 ring-[#1fe374]/30">
                    <FileText className="h-4 w-4" />
                  </span>
                  <div>
                    <h3 className="text-sm font-bold text-white">NERDC 2026 Lesson Notes &amp; Lecture Studio</h3>
                    <p className="mt-0.5 text-sm text-slate-400">
                      Build structured weekly lesson plans, worked examples, and class guides aligned with national schemes of work.
                    </p>
                  </div>
                </div>

                <div className="flex items-start gap-3.5">
                  <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[#1fe374]/15 text-[#1fe374] ring-1 ring-[#1fe374]/30">
                    <Mic className="h-4 w-4" />
                  </span>
                  <div>
                    <h3 className="text-sm font-bold text-white">Voice-Assisted Drafting &amp; Homework Studio</h3>
                    <p className="mt-0.5 text-sm text-slate-400">
                      Dictate teaching ideas on the go, create structured homework sets, and organize your personal document library.
                    </p>
                  </div>
                </div>

                <div className="flex items-start gap-3.5">
                  <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[#1fe374]/15 text-[#1fe374] ring-1 ring-[#1fe374]/30">
                    <Send className="h-4 w-4" />
                  </span>
                  <div>
                    <h3 className="text-sm font-bold text-white">Verified Handout Publishing &amp; Portable Ownership</h3>
                    <p className="mt-0.5 text-sm text-slate-400">
                      Students only receive handouts you explicitly publish—while your private library stays yours even if you teach across campuses.
                    </p>
                  </div>
                </div>
              </div>

              <div className="mt-8 flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={() => handleOpenTeachersSuiteAuth('login')}
                  className="inline-flex items-center gap-2 rounded-full bg-[#1fe374] px-6 py-3 text-sm font-bold text-[#02120b] shadow-[0_0_24px_-4px_rgba(31,227,116,0.55)] transition hover:bg-[#3df08c]"
                >
                  <span>Sign In to Teachers Suite</span>
                  <ArrowRight className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => handleOpenTeachersSuiteAuth('register')}
                  className="inline-flex items-center gap-2 rounded-full border border-[#1fe374]/55 bg-[#052922]/80 px-6 py-3 text-sm font-semibold text-emerald-100 transition hover:border-[#1fe374] hover:bg-[#073a30]"
                >
                  <span>Create Educator Account</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setActiveDemoTab('teachers_suite');
                    const el = document.getElementById('demo');
                    el?.scrollIntoView({ behavior: 'smooth' });
                  }}
                  className="inline-flex items-center gap-1.5 px-2 py-2 text-xs font-semibold text-slate-300 underline decoration-slate-500/60 underline-offset-4 transition hover:text-[#1fe374]"
                >
                  <span>Preview Teachers Suite</span>
                </button>
              </div>
            </div>

            {/* Clean Educator Studio Preview Card */}
            <div className="mt-10 lg:col-span-6 lg:mt-0">
              <div className="rounded-2xl border border-[#1fe374]/35 bg-[#061c28] p-6 shadow-2xl shadow-emerald-950/60">
                <div className="flex items-center justify-between border-b border-white/10 pb-4">
                  <div className="flex items-center gap-2.5">
                    <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-[#1fe374]/15 text-[#1fe374]">
                      <NotebookPen className="h-5 w-5" />
                    </span>
                    <div>
                      <div className="text-sm font-bold text-white">Teachers Suite Workspace</div>
                      <div className="text-xs text-slate-400">Private Educator Account · Linked to Assigned Classes</div>
                    </div>
                  </div>
                  <span className="rounded-full bg-[#1fe374]/15 px-2.5 py-1 text-[11px] font-semibold text-[#1fe374]">
                    Private Library
                  </span>
                </div>

                <div className="mt-5 grid gap-3 sm:grid-cols-2">
                  <div className="rounded-xl border border-white/10 bg-[#04141d] p-4">
                    <div className="text-xs font-semibold text-slate-400">Personal Lesson Notes</div>
                    <div className="mt-1 text-2xl font-extrabold text-white">36 Drafts</div>
                    <div className="mt-1 text-xs text-emerald-300">Visible only to you</div>
                  </div>
                  <div className="rounded-xl border border-white/10 bg-[#04141d] p-4">
                    <div className="text-xs font-semibold text-slate-400">Published Class Handouts</div>
                    <div className="mt-1 text-2xl font-extrabold text-white">14 Live</div>
                    <div className="mt-1 text-xs text-sky-300">Shared to JSS 2A &amp; SS 1B</div>
                  </div>
                </div>

                <div className="mt-4 space-y-2.5">
                  <div className="flex items-center justify-between rounded-xl border border-white/10 bg-[#082433] px-4 py-3 text-xs">
                    <div>
                      <div className="font-semibold text-white">Week 6: Living &amp; Non-Living Systems</div>
                      <div className="text-slate-400">NERDC 2026 · Lesson Guide + Diagrams</div>
                    </div>
                    <span className="rounded-full bg-emerald-500/20 px-2.5 py-1 font-semibold text-emerald-300">
                      Published
                    </span>
                  </div>
                  <div className="flex items-center justify-between rounded-xl border border-white/10 bg-[#082433] px-4 py-3 text-xs">
                    <div>
                      <div className="font-semibold text-white">SS 1 Revision Exercise Pack</div>
                      <div className="text-slate-400">Homework Studio · Auto-syncs to Parent Portal</div>
                    </div>
                    <span className="rounded-full bg-amber-500/20 px-2.5 py-1 font-semibold text-amber-300">
                      Private Draft
                    </span>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Section 3: Interactive Tour */}
        <section id="demo" className="border-t border-slate-200 bg-slate-50 py-20 sm:py-24">
          <div className="mx-auto max-w-6xl px-5 sm:px-6 lg:px-8">
            <div className="mx-auto max-w-3xl text-center">
              <p className="text-xs font-bold uppercase tracking-widest text-emerald-700">
                {demoSection.eyebrow || 'Interactive Tour'}
              </p>
              <h2 className="mt-2 text-3xl font-extrabold tracking-tight text-slate-950 sm:text-4xl">
                {demoSection.title || 'See how it works day to day'}
              </h2>
              <p className="mt-3 text-sm text-slate-600 sm:text-base">
                {demoSection.subtitle ||
                  'Click any department to preview how teachers, bursars, students, and parents stay connected. No live school data is shown.'}
              </p>
            </div>

            {/* Department Selector Tabs */}
            <div className="mt-10 flex flex-wrap justify-center gap-2">
              {DEMO_TABS.map((tab) => {
                const active = tab.id === activeDemoTab;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setActiveDemoTab(tab.id)}
                    className={
                      active
                        ? 'rounded-full bg-[#031c18] px-4 py-2 text-xs font-bold text-[#1fe374] shadow-sm ring-1 ring-[#1fe374]/50 sm:text-sm'
                        : 'rounded-full border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 transition hover:border-emerald-400 hover:text-emerald-800 sm:text-sm'
                    }
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>

            {/* Interactive Preview Panel */}
            <div className="mt-8 grid gap-8 rounded-3xl border border-slate-200 bg-white p-6 shadow-sm lg:grid-cols-12 lg:p-8">
              <div className="lg:col-span-5">
                <span className="inline-flex rounded-full bg-emerald-100 px-3 py-1 text-xs font-bold text-emerald-800">
                  {currentDemo.label}
                </span>
                <h3 className="mt-3 text-2xl font-extrabold tracking-tight text-slate-950">
                  {currentDemo.title}
                </h3>
                <p className="mt-3 text-sm leading-relaxed text-slate-600">
                  {currentDemo.summary}
                </p>
                <ul className="mt-5 space-y-2.5">
                  {currentDemo.highlights.map((bullet) => (
                    <li key={bullet} className="flex items-start gap-2.5 text-sm text-slate-700">
                      <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
                      <span>{bullet}</span>
                    </li>
                  ))}
                </ul>
              </div>

              <div className="lg:col-span-7">
                <div className="h-full rounded-2xl border border-slate-800 bg-[#04131d] p-5 text-white shadow-inner">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-3.5">
                    <div className="text-sm font-bold text-white">{currentDemo.previewHeader}</div>
                    <span className="rounded-full bg-[#1fe374]/15 px-2.5 py-0.5 text-[11px] font-semibold text-[#1fe374]">
                      {currentDemo.previewBadge}
                    </span>
                  </div>
                  <div className="mt-4 space-y-3">
                    {currentDemo.previewRows.map((row) => (
                      <div
                        key={row.left}
                        className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/10 bg-[#082030] px-4 py-3.5"
                      >
                        <div>
                          <div className="text-sm font-semibold text-white">{row.left}</div>
                          <div className="mt-0.5 text-xs text-slate-400">{row.middle}</div>
                        </div>
                        <span
                          className={
                            row.tone === 'emerald'
                              ? 'rounded-full bg-emerald-500/20 px-3 py-1 text-xs font-semibold text-emerald-300'
                              : row.tone === 'amber'
                                ? 'rounded-full bg-amber-500/20 px-3 py-1 text-xs font-semibold text-amber-300'
                                : 'rounded-full bg-sky-500/20 px-3 py-1 text-xs font-semibold text-sky-300'
                          }
                        >
                          {row.right}
                        </span>
                      </div>
                    ))}
                  </div>
                  <p className="mt-4 text-right text-[11px] text-slate-400">
                    Sample walkthrough view · No live school data is shown.
                  </p>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Section 4: Safety & Roles */}
        <section id="security" className="bg-white py-20 sm:py-24">
          <div className="mx-auto max-w-6xl px-5 sm:px-6 lg:px-8">
            <div className="mx-auto max-w-3xl text-center">
              <p className="text-xs font-bold uppercase tracking-widest text-emerald-700">
                {audienceSection.eyebrow || 'Safety & Roles'}
              </p>
              <h2 className="mt-2 text-3xl font-extrabold tracking-tight text-slate-950 sm:text-4xl">
                {audienceSection.title || 'Everyone sees only what they should'}
              </h2>
              <p className="mt-3 text-base text-slate-600">
                {audienceSection.subtitle}
              </p>
            </div>

            <div className="mt-12 grid gap-6 sm:grid-cols-2 lg:grid-cols-4">
              {audienceItems.map((roleItem) => (
                <div
                  key={roleItem.id}
                  className="rounded-2xl border border-slate-200 bg-slate-50/70 p-6 transition hover:border-emerald-300 hover:bg-white hover:shadow-sm"
                >
                  {roleItem.badge && (
                    <span className="inline-flex rounded-full bg-emerald-100 px-2.5 py-0.5 text-[11px] font-bold text-emerald-800">
                      {roleItem.badge}
                    </span>
                  )}
                  <h3 className="mt-3 text-base font-bold text-slate-950">{roleItem.title}</h3>
                  <p className="mt-2 text-sm leading-relaxed text-slate-600">
                    {roleItem.description}
                  </p>
                </div>
              ))}
            </div>

            <div className="mt-10 flex flex-wrap items-center justify-center gap-3 rounded-2xl border border-emerald-200 bg-emerald-50/70 px-6 py-4 text-center text-sm text-emerald-950">
              <ShieldCheck className="h-5 w-5 text-emerald-700" />
              <span className="font-semibold">NDPR &amp; FERPA Privacy Aligned</span>
              <span className="text-emerald-700">•</span>
              <span className="text-slate-700">
                School records stay isolated per campus, and teacher personal notes stay private to each educator.
              </span>
            </div>
          </div>
        </section>

        {/* Section 5: FAQ */}
        <section id="faq" className="border-t border-slate-200 bg-slate-50 py-20 sm:py-24">
          <div className="mx-auto max-w-3xl px-5 sm:px-6">
            <div className="text-center">
              <p className="text-xs font-bold uppercase tracking-widest text-emerald-700">
                {faqSection.eyebrow || 'FAQ'}
              </p>
              <h2 className="mt-2 text-3xl font-extrabold tracking-tight text-slate-950">
                {faqSection.title || 'Common questions from school leaders'}
              </h2>
              {faqSection.subtitle && (
                <p className="mt-2 text-sm text-slate-600">{faqSection.subtitle}</p>
              )}
            </div>

            <div className="mt-10 space-y-3">
              {faqItems.map((faq, idx) => (
                <details
                  key={faq.id}
                  open={idx === 0}
                  className="group rounded-2xl border border-slate-200 bg-white p-5 shadow-xs"
                >
                  <summary className="flex cursor-pointer list-none items-center justify-between gap-4 font-bold text-slate-950">
                    <span>{faq.title}</span>
                    <ArrowUpRight className="h-4 w-4 shrink-0 text-emerald-600 transition-transform group-open:rotate-90" />
                  </summary>
                  <p className="mt-3 text-sm leading-relaxed text-slate-600">
                    {faq.description}
                  </p>
                </details>
              ))}
            </div>
          </div>
        </section>

        {/* Section 6: Closing CTA */}
        <section className="bg-[#020f17] py-20 text-white">
          <div className="mx-auto max-w-3xl px-5 text-center sm:px-6">
            <p className="text-xs font-bold uppercase tracking-widest text-[#1fe374]">
              {closingSection.eyebrow || 'Get Started'}
            </p>
            <h2 className="mt-2 text-3xl font-extrabold tracking-tight text-white sm:text-4xl">
              {closingSection.title || 'Ready to bring your whole school together?'}
            </h2>
            <p className="mt-3 text-base text-slate-300">
              {closingSection.subtitle ||
                'Start onboarding through Curriculum Server or sign in to your school portal.'}
            </p>
            <div className="mt-8 flex flex-col items-center justify-center gap-3.5 sm:flex-row">
              <button
                type="button"
                data-canonical-destination={CANONICAL_LANDING_URLS.SERVER}
                onClick={handleStartOnboarding}
                className="w-full rounded-full bg-[#1fe374] px-8 py-3.5 text-sm font-bold text-[#02120b] shadow-[0_0_28px_-4px_rgba(31,227,116,0.7)] transition hover:bg-[#3df08c] sm:w-auto sm:text-base"
              >
                {closingSection.ctaLabel || 'Onboard Your School →'}
              </button>
              <button
                type="button"
                onClick={handleOpenSchoolPortal}
                className="w-full rounded-full border border-[#1fe374]/50 bg-[#051d24] px-8 py-3.5 text-sm font-semibold text-white transition hover:border-[#1fe374] hover:bg-[#082c33] sm:w-auto sm:text-base"
              >
                {closingSection.secondaryCtaLabel || 'School Sign In'}
              </button>
            </div>
          </div>
        </section>
      </main>

      <LandingFooter
        variant="curriculum_flow"
        footer={footer}
        canEditFooter={false}
        onSwitchToServer={handleStartOnboarding}
        onOpenUniversalOnboarding={handleStartOnboarding}
        onOpenSchoolSignIn={handleOpenSchoolPortal}
      />
    </div>
  );
};

export default CurriculumFlowPublicHome;
