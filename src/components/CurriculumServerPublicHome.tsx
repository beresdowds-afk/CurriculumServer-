import React, { useEffect, useMemo, useState } from 'react';
import type {
  PublicCommercialBillingCycle,
  PublicCommercialCatalog,
  PublicCommercialPlan,
  PublicPlanSelectionPayload
} from '../../packages/shared-types/src/commercialBillingArchitecture';
import type {
  CentralWebsiteConfiguration,
  LandingFooterConfig
} from '../types/homepageEngine';
import { createDefaultLandingFooter } from '../data/homepageTemplatesData';
import { createDefaultCentralWebsiteConfig } from '../data/centralWebsiteDefaults';
import { homepageClient } from '../services/homepageClient';
import {
  commercialBillingClient,
  subscribePriceBookUpdates
} from '../services/commercialBillingClient';
import { CANONICAL_LANDING_URLS } from '../services/domainRouter';
import { LandingFooter } from './LandingFooter';

export type ServerControlPlaneTabId =
  | 'dashboard'
  | 'storage_db'
  | 'apps_registry'
  | 'iam_audit'
  | 'cbt_engine'
  | 'research_policy';

interface CurriculumServerPublicHomeProps {
  onGetStarted: (selectedPlan?: PublicPlanSelectionPayload) => void;
  onExploreFlow: () => void;
  onOpenControlPlaneLogin?: () => void;
  onOpenCustomerPortalLogin?: () => void;
  onNavigateToConsole?: () => void;
  onNavigateToControlPlaneTab?: (tab: ServerControlPlaneTabId) => void;
  initialFooter?: LandingFooterConfig;
  initialCatalog?: PublicCommercialCatalog | null;
  websiteConfigOverride?: CentralWebsiteConfiguration;
}

const BILLING_CYCLES: { id: PublicCommercialBillingCycle; label: string }[] = [
  { id: 'monthly', label: 'Monthly' },
  { id: 'yearly', label: 'Annual' },
  { id: 'lease_to_own', label: 'Lease-to-Own' }
];

function formatNgn(amount: number): string {
  return `₦${Math.round(amount).toLocaleString('en-NG')}`;
}

export const CurriculumServerPublicHome: React.FC<CurriculumServerPublicHomeProps> = ({
  onGetStarted,
  onExploreFlow,
  onOpenControlPlaneLogin,
  onNavigateToConsole,
  initialFooter,
  initialCatalog,
  websiteConfigOverride
}) => {
  const [studentCount, setStudentCount] = useState<number>(800);
  const [billingCycle, setBillingCycle] = useState<PublicCommercialBillingCycle>('yearly');
  const [centralConfig, setCentralConfig] = useState<CentralWebsiteConfiguration>(
    websiteConfigOverride || createDefaultCentralWebsiteConfig('curriculum_server')
  );
  const [footer, setFooter] = useState<LandingFooterConfig>(
    websiteConfigOverride?.footer || initialFooter || createDefaultLandingFooter('curriculum_server')
  );
  const [publishedCatalog, setPublishedCatalog] = useState<PublicCommercialCatalog | null>(
    initialCatalog ?? null
  );

  useEffect(() => {
    let active = true;

    const loadPublishedCatalog = async () => {
      try {
        const res = await commercialBillingClient.getActiveCatalog();
        if (active) {
          setPublishedCatalog(res.catalog);
        }
      } catch {
        if (active) {
          setPublishedCatalog(null);
        }
      }
    };

    if (websiteConfigOverride) {
      setCentralConfig(websiteConfigOverride);
      if (websiteConfigOverride.footer) setFooter(websiteConfigOverride.footer);
    } else {
      void homepageClient
        .getPublicCentralWebsite('curriculum_server')
        .then(cfg => {
          if (active && cfg) {
            setCentralConfig(cfg);
            if (!initialFooter && cfg.footer) setFooter(cfg.footer);
          }
        })
        .catch(() => {
          // Retain default canonical configuration when offline
        });
    }

    if (!initialFooter && !websiteConfigOverride) {
      setFooter(homepageClient.getCachedPlatformFooter('curriculum_server'));
      void homepageClient
        .getPlatformFooter('curriculum_server')
        .then(res => {
          if (active && res) setFooter(res);
        })
        .catch(() => {
          // Retain cached/default platform footer when offline
        });
    }

    const unsubCentral = homepageClient.subscribeCentralWebsite('curriculum_server', next => {
      if (active && !websiteConfigOverride) {
        setCentralConfig(next);
        if (next.footer) setFooter(next.footer);
      }
    });

    const unsubFooter = homepageClient.subscribePlatformFooter('curriculum_server', next => {
      if (active && !websiteConfigOverride) setFooter(next);
    });

    if (initialCatalog === undefined) {
      void loadPublishedCatalog();
    }

    const unsubscribePricing = subscribePriceBookUpdates(() => {
      void loadPublishedCatalog();
    });

    return () => {
      active = false;
      unsubCentral();
      unsubFooter();
      unsubscribePricing();
    };
  }, [initialFooter, initialCatalog, websiteConfigOverride]);

  const isDedicatedRecommended = studentCount >= 3000;

  const publishedPlans = useMemo(
    () => (publishedCatalog?.available ? publishedCatalog.publicPlans || [] : []),
    [publishedCatalog]
  );
  const hasPublishedCatalog = publishedPlans.length > 0;

  const openControlPlaneLogin = () => {
    if (onOpenControlPlaneLogin) {
      onOpenControlPlaneLogin();
      return;
    }
    onNavigateToConsole?.();
  };

  const getCycleQuoteAmount = (
    plan: PublicCommercialPlan,
    cycle: PublicCommercialBillingCycle
  ): number | null => {
    if (plan.isCustomQuote) return null;
    if (cycle === 'monthly') return plan.pricing.monthlyNgn;
    if (cycle === 'lease_to_own') return plan.pricing.leaseToOwnMonthlyNgn;
    return plan.pricing.yearlyNgn;
  };

  const buildPlanSelection = (plan: PublicCommercialPlan): PublicPlanSelectionPayload => ({
    planId: plan.planId,
    serviceId: plan.serviceId,
    planName: plan.name,
    tierKey: plan.tierKey,
    billingCycle,
    priceBookVersionId: publishedCatalog?.priceBookVersionId || '',
    versionCode: publishedCatalog?.versionCode || '',
    currency: plan.currency || 'NGN',
    quotedAmountNgn: getCycleQuoteAmount(plan, billingCycle),
    isCustomQuote: plan.isCustomQuote,
    includedSuites: plan.includedSuites || []
  });

  return (
    <div className="min-h-screen bg-[#07070c] text-slate-100 antialiased selection:bg-[#9333ea]/30 selection:text-white">
      {/* Top Navigation */}
      <header className="sticky top-0 z-50 border-b border-white/10 bg-[#08070f]/90 backdrop-blur-md">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-5 py-4">
          {/* Brand */}
          <a
            href="#top"
            className="flex items-center gap-2.5 text-lg font-bold tracking-tight text-white"
          >
            <svg
              className="h-7 w-7 shrink-0"
              viewBox="0 0 28 28"
              fill="none"
              aria-hidden="true"
            >
              <path
                d="M14 3L24 8.5L14 14L4 8.5L14 3Z"
                fill="#a855f7"
              />
              <path
                d="M4 13.75L14 19.25L24 13.75"
                stroke="#9333ea"
                strokeWidth="2.4"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              <path
                d="M4 18.75L14 24.25L24 18.75"
                stroke="#7e22ce"
                strokeWidth="2.4"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            <span>{centralConfig.header.brandLabel || 'Curriculum Server'}</span>
          </a>

          {/* Center Navigation */}
          <nav className="hidden items-center gap-7 text-sm font-medium text-slate-300 md:flex">
            {centralConfig.header.navLinks.map(link => (
              <a key={link.id} href={link.href} className="transition hover:text-white">
                {link.label}
              </a>
            ))}
          </nav>

          {/* Actions */}
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={openControlPlaneLogin}
              className="rounded-lg border border-white/15 bg-white/[0.04] px-4 py-2 text-sm font-medium text-slate-200 transition hover:border-white/25 hover:bg-white/10 hover:text-white"
            >
              {centralConfig.header.secondaryCtaLabel || 'Admin Login'}
            </button>
            <button
              type="button"
              onClick={() => onGetStarted()}
              className="rounded-lg bg-[#9333ea] px-4 py-2 text-sm font-semibold text-white shadow-[0_0_20px_rgba(147,51,234,0.45)] transition hover:bg-[#a855f7]"
            >
              {centralConfig.header.primaryCtaLabel || 'Get Started'}
            </button>
          </div>
        </div>
      </header>

      <main id="top">
        {/* Hero Section */}
        <section className="relative overflow-hidden bg-[#07070c] py-20 sm:py-24 lg:py-28">
          {/* Ambient radial purple lighting */}
          <div className="pointer-events-none absolute -top-24 right-[-6rem] h-[28rem] w-[28rem] rounded-full bg-[#7e22ce]/25 blur-[120px]" />
          <div className="pointer-events-none absolute bottom-[-8rem] left-[-6rem] h-[24rem] w-[28rem] rounded-full bg-[#6b21a8]/20 blur-[120px]" />
          <div className="pointer-events-none absolute top-1/2 left-1/2 h-80 w-[44rem] -translate-x-1/2 -translate-y-1/2 rounded-full bg-[#9333ea]/10 blur-[110px]" />

          {/* Left symmetric server-node network illustration */}
          <svg
            aria-hidden="true"
            viewBox="0 0 280 240"
            fill="none"
            className="pointer-events-none absolute top-1/2 left-4 hidden h-60 w-72 -translate-y-1/2 select-none opacity-75 lg:block xl:left-12"
          >
            {/* Connectors */}
            <path d="M52 24H98C106 24 112 30 112 38V68" stroke="#6d4aff" strokeOpacity="0.32" strokeWidth="1.4" />
            <path d="M40 100H88" stroke="#6d4aff" strokeOpacity="0.32" strokeWidth="1.4" />
            <path d="M126 126V150C126 158 120 164 112 164H56C48 164 42 170 42 178V186" stroke="#6d4aff" strokeOpacity="0.32" strokeWidth="1.4" />
            <path d="M126 126V186" stroke="#6d4aff" strokeOpacity="0.32" strokeWidth="1.4" />
            <path d="M164 98H198C206 98 212 104 212 112V186" stroke="#6d4aff" strokeOpacity="0.32" strokeWidth="1.4" />
            <path d="M164 106C164 128 178 144 198 144H212" stroke="#6d4aff" strokeOpacity="0.22" strokeWidth="1.2" />
            {/* Server Rack */}
            <rect x="88" y="68" width="76" height="58" rx="10" fill="#171429" fillOpacity="0.85" stroke="#7c3aed" strokeOpacity="0.45" strokeWidth="1.5" />
            <rect x="96" y="76" width="60" height="12" rx="3" fill="#231c40" stroke="#7c3aed" strokeOpacity="0.35" strokeWidth="1" />
            <circle cx="103" cy="82" r="1.8" fill="#a855f7" fillOpacity="0.7" />
            <rect x="112" y="81" width="36" height="2" rx="1" fill="#a855f7" fillOpacity="0.3" />
            <rect x="96" y="92" width="60" height="12" rx="3" fill="#231c40" stroke="#7c3aed" strokeOpacity="0.35" strokeWidth="1" />
            <circle cx="103" cy="98" r="1.8" fill="#a855f7" fillOpacity="0.7" />
            <rect x="112" y="97" width="36" height="2" rx="1" fill="#a855f7" fillOpacity="0.3" />
            <rect x="96" y="108" width="60" height="12" rx="3" fill="#231c40" stroke="#7c3aed" strokeOpacity="0.35" strokeWidth="1" />
            <circle cx="103" cy="114" r="1.8" fill="#a855f7" fillOpacity="0.7" />
            <rect x="112" y="113" width="36" height="2" rx="1" fill="#a855f7" fillOpacity="0.3" />
            {/* Peripheral nodes */}
            <rect x="24" y="10" width="28" height="28" rx="7" fill="#141224" stroke="#7c3aed" strokeOpacity="0.32" strokeWidth="1.3" />
            <rect x="12" y="86" width="28" height="28" rx="7" fill="#141224" stroke="#7c3aed" strokeOpacity="0.32" strokeWidth="1.3" />
            <rect x="28" y="186" width="28" height="28" rx="7" fill="#141224" stroke="#7c3aed" strokeOpacity="0.28" strokeWidth="1.3" />
            <rect x="112" y="186" width="28" height="28" rx="7" fill="#141224" stroke="#7c3aed" strokeOpacity="0.32" strokeWidth="1.3" />
            <rect x="198" y="186" width="28" height="28" rx="7" fill="#141224" stroke="#7c3aed" strokeOpacity="0.32" strokeWidth="1.3" />
          </svg>

          {/* Right symmetric server-node network illustration */}
          <svg
            aria-hidden="true"
            viewBox="0 0 280 240"
            fill="none"
            className="pointer-events-none absolute top-1/2 right-4 hidden h-60 w-72 -translate-y-1/2 -scale-x-100 select-none opacity-75 lg:block xl:right-12"
          >
            <path d="M52 24H98C106 24 112 30 112 38V68" stroke="#6d4aff" strokeOpacity="0.32" strokeWidth="1.4" />
            <path d="M40 100H88" stroke="#6d4aff" strokeOpacity="0.32" strokeWidth="1.4" />
            <path d="M126 126V150C126 158 120 164 112 164H56C48 164 42 170 42 178V186" stroke="#6d4aff" strokeOpacity="0.32" strokeWidth="1.4" />
            <path d="M126 126V186" stroke="#6d4aff" strokeOpacity="0.32" strokeWidth="1.4" />
            <path d="M164 98H198C206 98 212 104 212 112V186" stroke="#6d4aff" strokeOpacity="0.32" strokeWidth="1.4" />
            <path d="M164 106C164 128 178 144 198 144H212" stroke="#6d4aff" strokeOpacity="0.22" strokeWidth="1.2" />
            <rect x="88" y="68" width="76" height="58" rx="10" fill="#171429" fillOpacity="0.85" stroke="#7c3aed" strokeOpacity="0.45" strokeWidth="1.5" />
            <rect x="96" y="76" width="60" height="12" rx="3" fill="#231c40" stroke="#7c3aed" strokeOpacity="0.35" strokeWidth="1" />
            <circle cx="103" cy="82" r="1.8" fill="#a855f7" fillOpacity="0.7" />
            <rect x="112" y="81" width="36" height="2" rx="1" fill="#a855f7" fillOpacity="0.3" />
            <rect x="96" y="92" width="60" height="12" rx="3" fill="#231c40" stroke="#7c3aed" strokeOpacity="0.35" strokeWidth="1" />
            <circle cx="103" cy="98" r="1.8" fill="#a855f7" fillOpacity="0.7" />
            <rect x="112" y="97" width="36" height="2" rx="1" fill="#a855f7" fillOpacity="0.3" />
            <rect x="96" y="108" width="60" height="12" rx="3" fill="#231c40" stroke="#7c3aed" strokeOpacity="0.35" strokeWidth="1" />
            <circle cx="103" cy="114" r="1.8" fill="#a855f7" fillOpacity="0.7" />
            <rect x="112" y="113" width="36" height="2" rx="1" fill="#a855f7" fillOpacity="0.3" />
            <rect x="24" y="10" width="28" height="28" rx="7" fill="#141224" stroke="#7c3aed" strokeOpacity="0.32" strokeWidth="1.3" />
            <rect x="12" y="86" width="28" height="28" rx="7" fill="#141224" stroke="#7c3aed" strokeOpacity="0.32" strokeWidth="1.3" />
            <rect x="28" y="186" width="28" height="28" rx="7" fill="#141224" stroke="#7c3aed" strokeOpacity="0.28" strokeWidth="1.3" />
            <rect x="112" y="186" width="28" height="28" rx="7" fill="#141224" stroke="#7c3aed" strokeOpacity="0.32" strokeWidth="1.3" />
            <rect x="198" y="186" width="28" height="28" rx="7" fill="#141224" stroke="#7c3aed" strokeOpacity="0.32" strokeWidth="1.3" />
          </svg>

          <div className="relative mx-auto max-w-4xl px-5 text-center">
            <div className="mb-7 inline-flex items-center gap-2 rounded-full border border-[#a855f7]/35 bg-[#151226]/85 px-4 py-1.5 text-[11px] font-semibold tracking-[0.08em] uppercase text-slate-200 shadow-[0_0_24px_rgba(147,51,234,0.28)]">
              <span className="h-2 w-2 rounded-full bg-[#22c55e]" />
              {centralConfig.hero.badgeText}
            </div>

            <h1 className="mx-auto max-w-4xl bg-gradient-to-r from-[#b8bfd4] via-white to-[#b8bfd4] bg-clip-text text-4xl font-extrabold tracking-tight text-transparent sm:text-5xl lg:text-[3.6rem] lg:leading-[1.12]">
              {centralConfig.hero.headline}
            </h1>

            <p className="mx-auto mt-6 max-w-2xl text-base leading-relaxed text-slate-300/90 sm:text-lg">
              {centralConfig.hero.subheadline}
            </p>

            <div className="mt-9 flex flex-col items-center justify-center gap-4 sm:flex-row">
              <button
                type="button"
                onClick={() => onGetStarted()}
                className="w-full rounded-full bg-gradient-to-r from-[#8b3dff] to-[#a855f7] px-8 py-3.5 text-sm font-semibold text-white shadow-[0_0_34px_rgba(168,85,247,0.72)] transition hover:brightness-110 sm:w-auto sm:text-base"
              >
                {centralConfig.hero.primaryCtaLabel}
              </button>
              <a
                href="#products"
                className="w-full rounded-full border border-white/18 bg-[#181722]/90 px-8 py-3.5 text-sm font-semibold text-slate-100 transition hover:border-white/25 hover:bg-white/10 sm:w-auto sm:text-base"
              >
                {centralConfig.hero.secondaryCtaLabel}
              </a>
            </div>

            <p className="mt-4 text-xs text-slate-400">
              {centralConfig.hero.supportingNote || 'Free institutional trial · No setup fees'}
            </p>

            {/* 3-Column Trust Card */}
            <div className="relative mx-auto mt-14 grid max-w-3xl grid-cols-1 items-center gap-5 overflow-hidden rounded-2xl border border-white/12 bg-[#141320]/75 px-6 py-6 shadow-[0_0_40px_rgba(147,51,234,0.14),0_25px_50px_-12px_rgba(0,0,0,0.7)] backdrop-blur-md sm:grid-cols-3 sm:gap-0">
              <div className="pointer-events-none absolute inset-x-12 bottom-0 h-px bg-gradient-to-r from-transparent via-[#a855f7]/45 to-transparent" />
              {centralConfig.hero.trustHighlights.slice(0, 3).map((item, idx) => (
                <div
                  key={`${item.label}-${idx}`}
                  className={`px-4 py-1 ${idx < 2 ? 'sm:border-r sm:border-white/10' : ''}`}
                >
                  <div className="text-xl font-bold text-white sm:text-2xl">{item.label}</div>
                  <div className="mt-1 text-xs text-slate-400">{item.sublabel}</div>
                </div>
              ))}
            </div>
          </div>
        </section>

        {/* Product Suite */}
        <section id="products" className="border-t border-white/10 bg-[#0f101a]/50 py-20">
          <div className="mx-auto max-w-6xl px-5">
            <div className="mx-auto max-w-2xl text-center">
              <p className="text-xs font-semibold uppercase tracking-widest text-[#a855f7]">
                Applications
              </p>
              <h2 className="mt-2 text-3xl font-bold tracking-tight text-white sm:text-4xl">
                Everything your institution needs, in one place
              </h2>
              <p className="mt-3 text-slate-400">
                Start with one application today and add more as your school grows.
              </p>
            </div>

            <div className="mt-12 grid gap-6 md:grid-cols-3">
              {/* Card 1 */}
              <div className="flex flex-col justify-between rounded-2xl border border-white/10 bg-[#0f101a] p-7 transition hover:border-[#9333ea]/40">
                <div>
                  <div className="flex items-center justify-between">
                    <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-[#9333ea]/15 text-[#a855f7]">
                      <svg
                        className="h-5 w-5"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        viewBox="0 0 24 24"
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          d="M12 14l9-5-9-5-9 5 9 5z"
                        />
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          d="M12 14l6.16-3.422A12.083 12.083 0 0112 21a12.083 12.083 0 01-6.16-10.422L12 14z"
                        />
                      </svg>
                    </span>
                    <span className="rounded-full bg-emerald-500/15 px-3 py-1 text-xs font-medium text-emerald-300">
                      Most Popular
                    </span>
                  </div>
                  <h3 className="mt-5 text-xl font-bold text-white">Curriculum Flow</h3>
                  <p className="mt-1 text-sm font-medium text-[#a855f7]">
                    Complete School Management
                  </p>
                  <p className="mt-3 text-sm leading-relaxed text-slate-400">
                    Lesson plan approvals, NERDC curriculum tracking, daily attendance, report
                    cards, and school fee billing.
                  </p>
                </div>
                <button
                  type="button"
                  data-canonical-destination={CANONICAL_LANDING_URLS.FLOW}
                  onClick={onExploreFlow}
                  className="mt-6 inline-flex items-center text-left text-sm font-semibold text-purple-300 hover:text-white"
                >
                  Explore Curriculum Flow &rarr;
                </button>
              </div>

              {/* Card 2 */}
              <div className="flex flex-col justify-between rounded-2xl border border-white/10 bg-[#0f101a] p-7 transition hover:border-[#9333ea]/40">
                <div>
                  <div className="flex items-center justify-between">
                    <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-[#9333ea]/15 text-[#a855f7]">
                      <svg
                        className="h-5 w-5"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        viewBox="0 0 24 24"
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          d="M9.75 17L9 20l-1 1h8l-1-1-.75-3M3 13h18M5 17h14a2 2 0 002-2V5a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z"
                        />
                      </svg>
                    </span>
                    <span className="rounded-full bg-white/10 px-3 py-1 text-xs font-medium text-slate-300">
                      Testing &amp; Exams
                    </span>
                  </div>
                  <h3 className="mt-5 text-xl font-bold text-white">CBT Exam Engine</h3>
                  <p className="mt-1 text-sm font-medium text-[#a855f7]">
                    Secure Computer-Based Testing
                  </p>
                  <p className="mt-3 text-sm leading-relaxed text-slate-400">
                    Run online or offline exams with cheat-proof browser lockdown, question banks,
                    and instant grading.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => onGetStarted()}
                  className="mt-6 inline-flex items-center text-left text-sm font-semibold text-purple-300 hover:text-white"
                >
                  See Exam Features &rarr;
                </button>
              </div>

              {/* Card 3 */}
              <div className="flex flex-col justify-between rounded-2xl border border-white/10 bg-[#0f101a] p-7 transition hover:border-[#9333ea]/40">
                <div>
                  <div className="flex items-center justify-between">
                    <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-[#9333ea]/15 text-[#a855f7]">
                      <svg
                        className="h-5 w-5"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        viewBox="0 0 24 24"
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z"
                        />
                      </svg>
                    </span>
                    <span className="rounded-full bg-white/10 px-3 py-1 text-xs font-medium text-slate-300">
                      Boards &amp; Gov
                    </span>
                  </div>
                  <h3 className="mt-5 text-xl font-bold text-white">Policy &amp; Analytics</h3>
                  <p className="mt-1 text-sm font-medium text-[#a855f7]">Multi-School Insights</p>
                  <p className="mt-3 text-sm leading-relaxed text-slate-400">
                    Track enrollment, school performance, and curriculum compliance across states
                    or school groups.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => onGetStarted()}
                  className="mt-6 inline-flex items-center text-left text-sm font-semibold text-purple-300 hover:text-white"
                >
                  Explore Analytics &rarr;
                </button>
              </div>
            </div>
          </div>
        </section>

        {/* Interactive School Size Estimator */}
        <section id="estimator" className="py-20">
          <div className="mx-auto max-w-4xl px-5">
            <div className="text-center">
              <p className="text-xs font-semibold uppercase tracking-widest text-[#a855f7]">
                Smart Sizing
              </p>
              <h2 className="mt-2 text-3xl font-bold tracking-tight text-white sm:text-4xl">
                Right-sized for your school
              </h2>
              <p className="mt-3 text-slate-400">
                Slide to match your student count and see the setup we recommend.
              </p>
            </div>

            <div className="mt-10 rounded-2xl border border-white/10 bg-[#0f101a] p-6 sm:p-10">
              {/* Slider Header */}
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <label htmlFor="studentRange" className="text-base font-medium text-slate-200">
                  How many students do you have?
                </label>
                <div className="text-2xl font-bold text-[#a855f7]">
                  <span id="studentCount">{studentCount.toLocaleString()}</span> students
                </div>
              </div>

              <input
                id="studentRange"
                type="range"
                min={200}
                max={6000}
                step={100}
                value={studentCount}
                onChange={e => setStudentCount(Number(e.target.value))}
                className="mt-6 h-2 w-full cursor-pointer appearance-none rounded-lg bg-slate-700 accent-[#9333ea] [&::-webkit-slider-thumb]:h-[22px] [&::-webkit-slider-thumb]:w-[22px] [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:border-[3px] [&::-webkit-slider-thumb]:border-[#f3e8ff] [&::-webkit-slider-thumb]:bg-[#9333ea] [&::-webkit-slider-thumb]:shadow-[0_0_12px_rgba(147,51,234,0.6)] [&::-moz-range-thumb]:h-[22px] [&::-moz-range-thumb]:w-[22px] [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:border-[3px] [&::-moz-range-thumb]:border-[#f3e8ff] [&::-moz-range-thumb]:bg-[#9333ea] [&::-moz-range-thumb]:shadow-[0_0_12px_rgba(147,51,234,0.6)]"
              />

              <div className="mt-3 flex justify-between text-xs text-slate-400">
                <span>200</span>
                <span>3,000+ (Dedicated Server)</span>
                <span>6,000+</span>
              </div>

              {/* Recommended Output Grid */}
              <div className="mt-8 grid gap-4 sm:grid-cols-3">
                <div className="rounded-xl border border-white/10 bg-[#151726] p-4">
                  <div className="text-xs font-medium uppercase tracking-wide text-slate-400">
                    Recommended Tier
                  </div>
                  <div id="planTier" className="mt-1.5 text-base font-bold text-white">
                    {isDedicatedRecommended
                      ? 'Dedicated Private Server'
                      : 'Standard Institutional'}
                  </div>
                  <div id="planSubtitle" className="mt-0.5 text-xs text-purple-300">
                    {isDedicatedRecommended
                      ? 'Single-Tenant Cloud Infrastructure'
                      : 'Shared Secure Cloud'}
                  </div>
                </div>

                <div className="rounded-xl border border-white/10 bg-[#151726] p-4">
                  <div className="text-xs font-medium uppercase tracking-wide text-slate-400">
                    Included Storage
                  </div>
                  <div id="storageTier" className="mt-1.5 text-base font-bold text-white">
                    {isDedicatedRecommended ? 'Dedicated Cloud Storage' : 'Managed Cloud Storage'}
                  </div>
                  <div className="mt-0.5 text-xs text-slate-400">Or connect Google Drive</div>
                </div>

                <div className="rounded-xl border border-white/10 bg-[#151726] p-4">
                  <div className="text-xs font-medium uppercase tracking-wide text-slate-400">
                    Data Protection
                  </div>
                  <div className="mt-1.5 text-base font-bold text-emerald-300">
                    Private &amp; Isolated
                  </div>
                  <div className="mt-0.5 text-xs text-slate-400">Automatic daily backups</div>
                </div>
              </div>

              <div className="mt-8 flex justify-end">
                <button
                  type="button"
                  onClick={() => onGetStarted()}
                  className="rounded-xl bg-[#9333ea] px-6 py-3 text-sm font-semibold text-white transition hover:bg-[#a855f7]"
                >
                  Start with this Setup &rarr;
                </button>
              </div>
            </div>
          </div>
        </section>

        {/* 3-Step Onboarding */}
        <section className="border-t border-white/10 bg-[#0f101a]/50 py-20">
          <div className="mx-auto max-w-6xl px-5">
            <div className="mx-auto max-w-2xl text-center">
              <p className="text-xs font-semibold uppercase tracking-widest text-[#a855f7]">
                How It Works
              </p>
              <h2 className="mt-2 text-3xl font-bold tracking-tight text-white sm:text-4xl">
                Up and running in days
              </h2>
            </div>

            <div className="mt-12 grid gap-8 md:grid-cols-3">
              <div className="rounded-2xl border border-white/10 bg-[#0f101a] p-7">
                <div className="text-sm font-bold text-[#a855f7]">01</div>
                <h3 className="mt-2 text-lg font-bold text-white">Create Your Profile</h3>
                <p className="mt-2 text-sm leading-relaxed text-slate-400">
                  Register your school online and save your progress anytime before launching.
                </p>
              </div>

              <div className="rounded-2xl border border-white/10 bg-[#0f101a] p-7">
                <div className="text-sm font-bold text-[#a855f7]">02</div>
                <h3 className="mt-2 text-lg font-bold text-white">Verify &amp; Choose Your Plan</h3>
                <p className="mt-2 text-sm leading-relaxed text-slate-400">
                  Complete quick school verification and pick a subscription or Lease-to-Own
                  option.
                </p>
              </div>

              <div className="rounded-2xl border border-white/10 bg-[#0f101a] p-7">
                <div className="text-sm font-bold text-[#a855f7]">03</div>
                <h3 className="mt-2 text-lg font-bold text-white">Go Live Automatically</h3>
                <p className="mt-2 text-sm leading-relaxed text-slate-400">
                  We set up your private workspace, staff logins, and curriculum templates for you.
                </p>
              </div>
            </div>
          </div>
        </section>

        {/* Trust & Security */}
        <section id="security" className="py-20">
          <div className="mx-auto max-w-6xl px-5">
            <div className="grid items-center gap-12 lg:grid-cols-2">
              <div>
                <p className="text-xs font-semibold uppercase tracking-widest text-[#a855f7]">
                  Security &amp; Ownership
                </p>
                <h2 className="mt-2 text-3xl font-bold tracking-tight text-white sm:text-4xl">
                  Built for privacy, ownership, and peace of mind.
                </h2>
                <p className="mt-4 leading-relaxed text-slate-400">
                  Every student record, grade, and financial entry stays protected—giving
                  proprietors, principals, and auditors full confidence.
                </p>
                <a
                  href="#contact"
                  className="mt-6 inline-flex items-center text-sm font-semibold text-purple-300 hover:text-white"
                >
                  Want the technical specs? View Architecture &amp; Security Docs &rarr;
                </a>
              </div>

              <div className="space-y-4">
                <div className="flex gap-4 rounded-2xl border border-white/10 bg-[#0f101a] p-5">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#9333ea]/15 text-[#a855f7]">
                    <svg
                      className="h-5 w-5"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      viewBox="0 0 24 24"
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z"
                      />
                    </svg>
                  </div>
                  <div>
                    <h3 className="font-bold text-white">Strict Data Privacy</h3>
                    <p className="mt-1 text-sm text-slate-400">
                      Every school’s records are locked separately so no other institution can ever
                      see your data. NDPR &amp; FERPA compliant.
                    </p>
                  </div>
                </div>

                <div className="flex gap-4 rounded-2xl border border-white/10 bg-[#0f101a] p-5">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#9333ea]/15 text-[#a855f7]">
                    <svg
                      className="h-5 w-5"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      viewBox="0 0 24 24"
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        d="M3 15a4 4 0 004 4h9a5 5 0 10-.1-9.999 5.002 5.002 0 10-9.78 2.096A4.001 4.001 0 003 15z"
                      />
                    </svg>
                  </div>
                  <div>
                    <h3 className="font-bold text-white">You Control Your Files</h3>
                    <p className="mt-1 text-sm text-slate-400">
                      Store records in our secure cloud, your school’s own Google Workspace Drive,
                      or both.
                    </p>
                  </div>
                </div>

                <div className="flex gap-4 rounded-2xl border border-white/10 bg-[#0f101a] p-5">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#9333ea]/15 text-[#a855f7]">
                    <svg
                      className="h-5 w-5"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      viewBox="0 0 24 24"
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z"
                      />
                    </svg>
                  </div>
                  <div>
                    <h3 className="font-bold text-white">Tamper-Proof History</h3>
                    <p className="mt-1 text-sm text-slate-400">
                      Every grade change, curriculum update, and admin approval is permanently
                      logged for easy auditing.
                    </p>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Pricing CTA Section (Live Published Plans or Clean Custom Quote CTA) */}
        <section
          id="pricing"
          data-pricing-state={hasPublishedCatalog ? 'published' : 'custom_quote'}
          className="border-t border-white/10 bg-[#0f101a]/50 py-20"
        >
          {hasPublishedCatalog ? (
            <div className="mx-auto max-w-6xl px-5">
              <div className="mx-auto max-w-2xl text-center">
                <p className="text-xs font-semibold uppercase tracking-widest text-[#a855f7]">
                  Pricing
                </p>
                <h2 className="mt-2 text-3xl font-bold tracking-tight text-white">
                  Flexible plans that grow with you
                </h2>
                <p className="mx-auto mt-4 max-w-xl text-slate-300">
                  Whether you are a single-campus academy or a state education board, choose
                  monthly subscriptions or our <strong>Lease-to-Own</strong> plan to own your
                  platform outright over time.
                </p>

                <div
                  role="tablist"
                  aria-label="Billing cycle"
                  className="mt-8 inline-flex flex-wrap justify-center gap-1 rounded-xl border border-white/10 bg-[#0f101a] p-1"
                >
                  {BILLING_CYCLES.map(cycle => {
                    const active = billingCycle === cycle.id;
                    return (
                      <button
                        key={cycle.id}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        onClick={() => setBillingCycle(cycle.id)}
                        className={`rounded-lg px-4 py-2 text-xs font-semibold transition ${
                          active
                            ? 'bg-[#9333ea] text-white shadow-sm'
                            : 'text-slate-300 hover:text-white'
                        }`}
                      >
                        {cycle.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="mt-12 grid gap-6 md:grid-cols-3">
                {publishedPlans.map(plan => {
                  const isHighlighted = Boolean(plan.isPopular || plan.isFeatured);
                  const renderPriceBlock = () => {
                    if (plan.isCustomQuote) {
                      return (
                        <div>
                          <div className="text-3xl font-extrabold text-white">Custom</div>
                          <div className="mt-1 text-xs text-slate-400">
                            {plan.customPriceCaption || 'Tailored institutional agreement'}
                          </div>
                        </div>
                      );
                    }
                    if (billingCycle === 'yearly') {
                      if (
                        plan.pricing.yearlyNgn === null ||
                        plan.pricing.yearlyMonthlyEquivalentNgn === null
                      ) {
                        return (
                          <div className="text-sm font-semibold text-slate-400">
                            Unavailable on this cycle
                          </div>
                        );
                      }
                      return (
                        <div>
                          <div className="flex items-baseline gap-1.5">
                            <span className="text-3xl font-extrabold text-white">
                              {formatNgn(plan.pricing.yearlyMonthlyEquivalentNgn)}
                            </span>
                            <span className="text-xs text-slate-400">/ month</span>
                          </div>
                          <div className="mt-1 text-xs text-slate-400">
                            Billed annually ({formatNgn(plan.pricing.yearlyNgn)} / year)
                          </div>
                        </div>
                      );
                    }
                    if (billingCycle === 'monthly') {
                      if (plan.pricing.monthlyNgn === null) {
                        return (
                          <div className="text-sm font-semibold text-slate-400">
                            Unavailable on this cycle
                          </div>
                        );
                      }
                      return (
                        <div className="flex items-baseline gap-1.5">
                          <span className="text-3xl font-extrabold text-white">
                            {formatNgn(plan.pricing.monthlyNgn)}
                          </span>
                          <span className="text-xs text-slate-400">/ month</span>
                        </div>
                      );
                    }
                    if (plan.pricing.leaseToOwnMonthlyNgn === null) {
                      return (
                        <div className="text-sm font-semibold text-slate-400">
                          Unavailable on this cycle
                        </div>
                      );
                    }
                    return (
                      <div>
                        <div className="flex items-baseline gap-1.5">
                          <span className="text-3xl font-extrabold text-white">
                            {formatNgn(plan.pricing.leaseToOwnMonthlyNgn)}
                          </span>
                          <span className="text-xs text-slate-400">/ month</span>
                        </div>
                        {plan.pricing.leaseToOwnDurationMonths && (
                          <div className="mt-1 text-xs text-slate-400">
                            {plan.pricing.leaseToOwnDurationMonths}-month Lease-to-Own plan
                          </div>
                        )}
                      </div>
                    );
                  };

                  return (
                    <div
                      key={plan.planId}
                      className={`flex flex-col justify-between rounded-2xl border p-7 ${
                        isHighlighted
                          ? 'border-[#9333ea]/60 bg-[#151726]'
                          : 'border-white/10 bg-[#0f101a]'
                      }`}
                    >
                      <div>
                        <div className="flex items-center justify-between gap-2">
                          <h3 className="text-xl font-bold text-white">{plan.name}</h3>
                          {(plan.badgeText || isHighlighted) && (
                            <span className="rounded-full bg-[#9333ea]/20 px-3 py-1 text-xs font-medium text-purple-200">
                              {plan.badgeText || 'Recommended'}
                            </span>
                          )}
                        </div>
                        <p className="mt-2 text-sm text-slate-400">{plan.description}</p>
                        <div className="mt-6">{renderPriceBlock()}</div>
                        <ul className="mt-6 space-y-2.5 text-sm text-slate-300">
                          {(plan.features || []).slice(0, 6).map(feat => (
                            <li key={feat} className="flex items-start gap-2.5">
                              <span className="font-bold text-emerald-400">&check;</span>
                              <span>{feat}</span>
                            </li>
                          ))}
                        </ul>
                      </div>
                      <button
                        type="button"
                        onClick={() => onGetStarted(buildPlanSelection(plan))}
                        className="mt-8 w-full rounded-xl bg-[#9333ea] px-5 py-3 text-sm font-semibold text-white transition hover:bg-[#a855f7]"
                      >
                        {plan.ctaLabel || `Select ${plan.name}`}
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : (
            <div className="mx-auto max-w-3xl px-5 text-center">
              <div className="rounded-2xl border border-[#9333ea]/30 bg-gradient-to-b from-[#9333ea]/10 to-[#0f101a] p-8 sm:p-12">
                <p className="text-xs font-semibold uppercase tracking-widest text-[#a855f7]">
                  Pricing
                </p>
                <h2 className="mt-2 text-3xl font-bold tracking-tight text-white">
                  Flexible plans that grow with you
                </h2>
                <p className="mx-auto mt-4 max-w-xl text-slate-300">
                  Whether you are a single-campus academy or a state education board, choose
                  monthly subscriptions or our <strong>Lease-to-Own</strong> plan to own your
                  platform outright over time.
                </p>
                <div className="mt-8">
                  <button
                    type="button"
                    onClick={() => onGetStarted()}
                    className="inline-flex rounded-xl bg-[#9333ea] px-8 py-3.5 text-base font-semibold text-white shadow-lg shadow-[#9333ea]/25 transition hover:bg-[#a855f7]"
                  >
                    Request a Custom Quote
                  </button>
                </div>
                <p className="mt-4 text-xs text-slate-400">
                  Tailored to your student count and selected modules.
                </p>
              </div>
            </div>
          )}
        </section>

        {/* FAQ */}
        <section id="faq" className="py-20">
          <div className="mx-auto max-w-3xl px-5">
            <div className="text-center">
              <p className="text-xs font-semibold uppercase tracking-widest text-[#a855f7]">FAQ</p>
              <h2 className="mt-2 text-3xl font-bold tracking-tight text-white">
                Frequently Asked Questions
              </h2>
            </div>

            <div className="mt-10 space-y-3">
              <details className="group rounded-xl border border-white/10 bg-[#0f101a] p-5" open>
                <summary className="flex cursor-pointer list-none items-center justify-between font-semibold text-white">
                  How is this different from regular school software?
                  <svg
                    className="h-5 w-5 text-slate-400 transition-transform group-open:rotate-180"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    viewBox="0 0 24 24"
                  >
                    <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
                  </svg>
                </summary>
                <p className="mt-3 text-sm leading-relaxed text-slate-400">
                  Most school apps lock every school into one rigid setup. Curriculum Server lets
                  you start simple and upgrade to dedicated private servers and extra modules—like
                  CBT exams—whenever you grow.
                </p>
              </details>

              <details className="group rounded-xl border border-white/10 bg-[#0f101a] p-5">
                <summary className="flex cursor-pointer list-none items-center justify-between font-semibold text-white">
                  Can we move to our own private server later?
                  <svg
                    className="h-5 w-5 text-slate-400 transition-transform group-open:rotate-180"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    viewBox="0 0 24 24"
                  >
                    <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
                  </svg>
                </summary>
                <p className="mt-3 text-sm leading-relaxed text-slate-400">
                  Yes. Larger schools and school groups can upgrade seamlessly from shared cloud
                  hosting to dedicated private infrastructure with zero data loss.
                </p>
              </details>

              <details className="group rounded-xl border border-white/10 bg-[#0f101a] p-5">
                <summary className="flex cursor-pointer list-none items-center justify-between font-semibold text-white">
                  How safe is our student and fee data?
                  <svg
                    className="h-5 w-5 text-slate-400 transition-transform group-open:rotate-180"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    viewBox="0 0 24 24"
                  >
                    <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
                  </svg>
                </summary>
                <p className="mt-3 text-sm leading-relaxed text-slate-400">
                  Your school&apos;s data is strictly separated, encrypted, and backed up
                  automatically. All staff actions are logged so proprietors always have full
                  visibility.
                </p>
              </details>

              <details className="group rounded-xl border border-white/10 bg-[#0f101a] p-5">
                <summary className="flex cursor-pointer list-none items-center justify-between font-semibold text-white">
                  What is the Lease-to-Own model?
                  <svg
                    className="h-5 w-5 text-slate-400 transition-transform group-open:rotate-180"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    viewBox="0 0 24 24"
                  >
                    <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
                  </svg>
                </summary>
                <p className="mt-3 text-sm leading-relaxed text-slate-400">
                  Instead of paying subscription fees forever, your institution can spread payments
                  over a fixed term to build equity and own your dedicated system outright.
                </p>
              </details>
            </div>
          </div>
        </section>

        {/* Final CTA */}
        <section id="get-started" className="border-t border-white/10 bg-[#0f101a]/50 py-20">
          <div className="mx-auto max-w-3xl px-5 text-center">
            <h2 className="text-3xl font-bold tracking-tight text-white sm:text-4xl">
              Ready to modernize your institution?
            </h2>
            <p className="mt-3 text-slate-400">
              Launch a secure, NERDC-aligned digital campus built for your school&apos;s future.
            </p>
            <div className="mt-8 flex flex-col items-center justify-center gap-3.5 sm:flex-row">
              <button
                type="button"
                onClick={() => onGetStarted()}
                className="w-full rounded-xl bg-[#9333ea] px-8 py-3.5 text-base font-semibold text-white shadow-lg shadow-[#9333ea]/25 transition hover:bg-[#a855f7] sm:w-auto"
              >
                Get Started Now &rarr;
              </button>
            </div>
          </div>
        </section>
      </main>

      <LandingFooter
        variant="curriculum_server"
        footer={footer}
        canEditFooter={false}
        onExploreFlow={onExploreFlow}
        onOpenControlPlaneLogin={openControlPlaneLogin}
      />
    </div>
  );
};

export default CurriculumServerPublicHome;
