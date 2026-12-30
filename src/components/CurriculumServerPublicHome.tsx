import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  BarChart3,
  BookOpenCheck,
  CheckCircle2,
  ClipboardCheck,
  FileText,
  GraduationCap,
  Handshake,
  KeyRound,
  Landmark,
  Layers,
  Lock,
  Menu,
  Mic,
  NotebookPen,
  Send,
  Shield,
  ShieldCheck,
  Sparkles,
  X,
  Zap
} from 'lucide-react';
import { LandingFooter } from './LandingFooter';
import { createDefaultLandingFooter } from '../data/homepageTemplatesData';
import {
  createDefaultCentralWebsiteConfig,
  DEFAULT_CENTRAL_HERO_IMAGES
} from '../data/centralWebsiteDefaults';
import { CANONICAL_LANDING_URLS } from '../services/domainRouter';
import { homepageClient } from '../services/homepageClient';
import { commercialBillingClient } from '../services/commercialBillingClient';
import type {
  CentralWebsiteConfiguration,
  FooterEditableFields
} from '../types/homepageEngine';
import type {
  PublicCommercialBillingCycle,
  PublicCommercialCatalog,
  PublicCommercialPlan,
  PublicPlanSelectionPayload
} from '../../packages/shared-types/src/commercialBillingArchitecture';

export interface CurriculumServerPublicHomeProps {
  onGetStarted: (selection?: PublicPlanSelectionPayload | null) => void;
  onExploreFlow: () => void;
  onOpenControlPlaneLogin?: () => void;
  onOpenCustomerPortalLogin?: () => void;
  onNavigateToConsole?: () => void;
  onNavigateToControlPlaneTab?: (tab: string) => void;
  initialCatalog?: PublicCommercialCatalog | null;
  initialFooter?: FooterEditableFields;
  websiteConfigOverride?: CentralWebsiteConfiguration | null;
  overrideConfig?: CentralWebsiteConfiguration | null;
}

function getProductIcon(id: string, title: string) {
  const lower = `${id} ${title}`.toLowerCase();
  if (lower.includes('flow')) return <GraduationCap className="h-6 w-6 text-white" />;
  if (lower.includes('teacher')) return <NotebookPen className="h-6 w-6 text-white" />;
  if (lower.includes('scme') || lower.includes('credential') || lower.includes('key')) {
    return <KeyRound className="h-6 w-6 text-white" />;
  }
  if (lower.includes('cbt') || lower.includes('exam') || lower.includes('assessment')) {
    return <ClipboardCheck className="h-6 w-6 text-white" />;
  }
  if (lower.includes('policy') || lower.includes('analytics')) {
    return <BarChart3 className="h-6 w-6 text-white" />;
  }
  return <Landmark className="h-6 w-6 text-white" />;
}

function getTrustIcon(idx: number) {
  if (idx === 0) return <Zap className="h-6 w-6 text-[#a855f7]" />;
  if (idx === 1) return <Lock className="h-6 w-6 text-[#a855f7]" />;
  return <Handshake className="h-6 w-6 text-[#a855f7]" />;
}

function renderHeadlineWithAccent(headline: string) {
  const accentPhrase = 'one secure platform.';
  const idx = headline.toLowerCase().indexOf(accentPhrase);
  if (idx === -1) {
    return <>{headline}</>;
  }
  const before = headline.slice(0, idx);
  const match = headline.slice(idx, idx + accentPhrase.length);
  const after = headline.slice(idx + accentPhrase.length);
  return (
    <>
      {before}
      <span className="bg-gradient-to-r from-[#a855f7] via-[#9333ea] to-[#c084fc] bg-clip-text text-transparent">
        {match}
      </span>
      {after}
    </>
  );
}

export const CurriculumServerPublicHome: React.FC<CurriculumServerPublicHomeProps> = ({
  onGetStarted,
  onExploreFlow,
  onOpenControlPlaneLogin,
  onNavigateToConsole,
  initialCatalog,
  initialFooter,
  websiteConfigOverride = null,
  overrideConfig = null
}) => {
  const effectiveOverride = websiteConfigOverride ?? overrideConfig;
  const defaultConfig = useMemo(() => createDefaultCentralWebsiteConfig('curriculum_server'), []);
  const [centralConfig, setCentralConfig] = useState<CentralWebsiteConfiguration>(
    effectiveOverride || defaultConfig
  );
  const [footer, setFooter] = useState<FooterEditableFields>(
    initialFooter || effectiveOverride?.footer || createDefaultLandingFooter('curriculum_server')
  );
  const [pricingCatalog, setPricingCatalog] = useState<PublicCommercialCatalog | null>(
    initialCatalog ?? null
  );
  const [billingCycle, setBillingCycle] = useState<PublicCommercialBillingCycle>('yearly');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [heroImageError, setHeroImageError] = useState(false);

  // Interactive Smart Sizing Estimator state
  const [studentCount, setStudentCount] = useState(450);
  const [selectedAddons, setSelectedAddons] = useState<string[]>(['Teachers Suite']);
  const [ownershipModel, setOwnershipModel] = useState<'subscription' | 'lease_to_own'>('subscription');

  useEffect(() => {
    if (initialCatalog !== undefined) {
      setPricingCatalog(initialCatalog);
    }
  }, [initialCatalog]);

  useEffect(() => {
    if (effectiveOverride) {
      setCentralConfig(effectiveOverride);
      setFooter(initialFooter || effectiveOverride.footer || createDefaultLandingFooter('curriculum_server'));
      setHeroImageError(false);
      return;
    }

    let cancelled = false;
    (async () => {
      try {
        const cfg = await homepageClient.getPublicCentralWebsite('curriculum_server');
        if (!cancelled && cfg) {
          setCentralConfig(cfg);
          if (cfg.footer && !initialFooter) {
            setFooter(cfg.footer);
          }
          setHeroImageError(false);
        }
      } catch {
        // Fallback cleanly to default central config
      }
    })();

    if (initialCatalog === undefined) {
      (async () => {
        try {
          const active = await commercialBillingClient.getActiveCatalog();
          if (!cancelled && active?.catalog) {
            setPricingCatalog(active.catalog);
          }
        } catch {
          // Keep clean quote fallback card when catalog isn't configured
        }
      })();
    }

    return () => {
      cancelled = true;
    };
  }, [effectiveOverride, initialFooter, initialCatalog]);

  const openControlPlaneLogin = () => {
    if (onOpenControlPlaneLogin) {
      onOpenControlPlaneLogin();
      return;
    }
    if (onNavigateToConsole) {
      onNavigateToConsole();
    }
  };

  const toggleAddon = (addon: string) => {
    setSelectedAddons((prev) =>
      prev.includes(addon) ? prev.filter((item) => item !== addon) : [...prev, addon]
    );
  };

  const recommendedSetup = useMemo(() => {
    if (studentCount <= 350) {
      return {
        tier: 'Starter Campus',
        hosting: 'Shared Cloud Workspace',
        description:
          'Fast setup for growing nurseries, primary schools, and single-campus secondary academies.'
      };
    }
    if (studentCount <= 1200) {
      return {
        tier: 'Standard Institutional',
        hosting: 'High-Priority Managed Cloud',
        description:
          'Ideal for established schools running full academics, Teachers Suite, bursary, and CBT exams.'
      };
    }
    return {
      tier: 'Dedicated District & Group',
      hosting: 'Dedicated Private Server',
      description:
        'Isolated private infrastructure built for multi-campus groups, large colleges, and education boards.'
    };
  }, [studentCount]);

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

  const productSection =
    centralConfig.sections.find((s) => s.type === 'product_intro' && s.enabled) ||
    defaultConfig.sections.find((s) => s.type === 'product_intro')!;
  const teachersSection =
    centralConfig.sections.find((s) => s.id === 'cs-teachers-suite' && s.enabled) ||
    defaultConfig.sections.find((s) => s.id === 'cs-teachers-suite')!;
  const securitySection =
    centralConfig.sections.find((s) => s.id === 'cs-security-value' && s.enabled) ||
    centralConfig.sections.find((s) => s.type === 'value_propositions' && s.id !== 'cs-teachers-suite' && s.enabled) ||
    defaultConfig.sections.find((s) => s.id === 'cs-security-value')!;
  const faqSection =
    centralConfig.sections.find((s) => s.type === 'faq' && s.enabled) ||
    defaultConfig.sections.find((s) => s.type === 'faq')!;
  const closingSection =
    centralConfig.sections.find((s) => s.type === 'subscription_cta' && s.enabled) ||
    defaultConfig.sections.find((s) => s.type === 'subscription_cta')!;

  const productItems =
    productSection.items && productSection.items.length > 0
      ? productSection.items
      : defaultConfig.sections.find((s) => s.type === 'product_intro')!.items;
  const teachersItems =
    teachersSection.items && teachersSection.items.length > 0
      ? teachersSection.items
      : defaultConfig.sections.find((s) => s.id === 'cs-teachers-suite')!.items;
  const securityItems =
    securitySection.items && securitySection.items.length > 0
      ? securitySection.items
      : defaultConfig.sections.find((s) => s.id === 'cs-security-value')!.items;
  const faqItems =
    faqSection.items && faqSection.items.length > 0
      ? faqSection.items
      : defaultConfig.sections.find((s) => s.type === 'faq')!.items;

  const activeHeroImage =
    !heroImageError && (heroConfig.heroImageUrl || DEFAULT_CENTRAL_HERO_IMAGES.curriculum_server)
      ? heroConfig.heroImageUrl || DEFAULT_CENTRAL_HERO_IMAGES.curriculum_server
      : null;

  const hasPublishedCatalog = Boolean(
    pricingCatalog?.available &&
      Array.isArray(pricingCatalog.publicPlans) &&
      pricingCatalog.publicPlans.length > 0
  );
  const publishedPlans: PublicCommercialPlan[] = hasPublishedCatalog
    ? pricingCatalog!.publicPlans
    : [];

  const brandWords = (headerConfig.brandLabel || 'Curriculum Server').trim().split(/\s+/);
  const brandLeading = brandWords.length > 1 ? brandWords.slice(0, -1).join(' ') : headerConfig.brandLabel;
  const brandTrailing = brandWords.length > 1 ? brandWords[brandWords.length - 1] : '';

  const formatNgn = (amount: number, currency = 'NGN') => {
    if (currency === 'NGN') {
      return `₦${Math.round(amount).toLocaleString('en-NG')}`;
    }
    return `${currency} ${Math.round(amount).toLocaleString('en-NG')}`;
  };

  const getCycleQuoteAmount = (plan: PublicCommercialPlan): number | null => {
    if (plan.isCustomQuote) return null;
    if (billingCycle === 'monthly') return plan.pricing.monthlyNgn;
    if (billingCycle === 'lease_to_own') return plan.pricing.leaseToOwnMonthlyNgn;
    return plan.pricing.yearlyNgn;
  };

  const handleSelectPublishedPlan = (plan: PublicCommercialPlan) => {
    if (!pricingCatalog) {
      onGetStarted(null);
      return;
    }
    const quotedAmountNgn = getCycleQuoteAmount(plan);
    onGetStarted({
      planId: plan.planId,
      serviceId: plan.serviceId,
      planName: plan.name,
      tierKey: plan.tierKey,
      billingCycle,
      priceBookVersionId: pricingCatalog.priceBookVersionId || '',
      versionCode: pricingCatalog.versionCode || '',
      currency: plan.currency,
      quotedAmountNgn,
      isCustomQuote: plan.isCustomQuote,
      includedSuites: plan.includedSuites
    });
  };

  return (
    <div id="top" className="min-h-screen w-full bg-[#07070c] text-slate-100 font-sans antialiased selection:bg-[#8b3dff]/35 selection:text-white">
      {/* Top Navigation Bar */}
      <header className="sticky top-0 z-40 border-b border-[#8b3dff]/25 bg-[#07070c]/90 backdrop-blur-md">
        <div className="mx-auto flex max-w-7xl items-center justify-between gap-4 px-5 py-3.5 sm:px-6 lg:px-8">
          <a href="#top" className="flex items-center gap-2.5 focus:outline-none">
            {centralConfig.logoUrl ? (
              <img
                src={centralConfig.logoUrl}
                alt={headerConfig.brandLabel || 'Curriculum Server'}
                referrerPolicy="no-referrer"
                className="h-9 w-9 rounded-lg object-contain"
              />
            ) : (
              <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-gradient-to-br from-[#8b3dff] to-[#6d28d9] text-white shadow-[0_0_20px_-2px_rgba(139,61,255,0.65)]">
                <Layers className="h-5 w-5" />
              </span>
            )}
            <span className="text-lg font-extrabold tracking-tight text-white">
              {brandLeading}{' '}
              {brandTrailing && <span className="text-[#a855f7]">{brandTrailing}</span>}
            </span>
          </a>

          <nav aria-label="Primary" className="hidden items-center gap-7 lg:flex">
            {navLinks.map((link) => (
              <a
                key={link.id}
                href={link.href}
                className="text-sm font-medium text-slate-200 transition hover:text-[#c084fc]"
              >
                {link.label}
              </a>
            ))}
          </nav>

          <div className="hidden items-center gap-2.5 md:flex">
            <button
              type="button"
              data-canonical-destination={CANONICAL_LANDING_URLS.FLOW}
              onClick={onExploreFlow}
              className="inline-flex items-center gap-1.5 rounded-full border border-emerald-400/50 bg-emerald-500/10 px-4 py-2 text-xs font-semibold text-emerald-200 transition hover:border-emerald-300 hover:bg-emerald-500/20 hover:text-white"
            >
              <span>Curriculum Flow &#8599;</span>
            </button>
            <button
              type="button"
              onClick={openControlPlaneLogin}
              className="rounded-full border border-[#8b3dff]/60 bg-[#120b24]/80 px-5 py-2 text-xs font-semibold text-white transition hover:border-[#a855f7] hover:bg-[#1c1138]"
            >
              {headerConfig.secondaryCtaLabel || 'Admin Login'}
            </button>
            <button
              type="button"
              onClick={() => onGetStarted()}
              className="rounded-full bg-gradient-to-r from-[#7c3aed] to-[#9333ea] px-5 py-2 text-xs font-bold text-white shadow-[0_0_24px_-3px_rgba(139,61,255,0.75)] transition hover:from-[#8b3dff] hover:to-[#a855f7]"
            >
              {headerConfig.primaryCtaLabel || 'Get Started'}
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
          <div className="border-t border-white/10 bg-[#0b0816] px-5 py-4 lg:hidden">
            <div className="flex flex-col gap-3">
              {navLinks.map((link) => (
                <a
                  key={link.id}
                  href={link.href}
                  onClick={() => setMobileMenuOpen(false)}
                  className="text-sm font-medium text-slate-200 hover:text-[#c084fc]"
                >
                  {link.label}
                </a>
              ))}
              <div className="mt-2 flex flex-col gap-2.5 border-t border-white/10 pt-3">
                <button
                  type="button"
                  data-canonical-destination={CANONICAL_LANDING_URLS.FLOW}
                  onClick={() => {
                    setMobileMenuOpen(false);
                    onExploreFlow();
                  }}
                  className="rounded-full border border-emerald-400/50 bg-emerald-500/10 px-4 py-2 text-xs font-semibold text-emerald-200"
                >
                  Curriculum Flow &#8599;
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMobileMenuOpen(false);
                    openControlPlaneLogin();
                  }}
                  className="rounded-full border border-[#8b3dff]/55 px-4 py-2 text-xs font-semibold text-white"
                >
                  {headerConfig.secondaryCtaLabel || 'Admin Login'}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMobileMenuOpen(false);
                    onGetStarted();
                  }}
                  className="rounded-full bg-[#8b3dff] px-4 py-2 text-xs font-bold text-white"
                >
                  {headerConfig.primaryCtaLabel || 'Get Started'}
                </button>
              </div>
            </div>
          </div>
        )}
      </header>

      <main>
        {/* Hero Section: Deep Obsidian + Flanking Glowing 3D Violet Server Stacks */}
        <section className="relative overflow-hidden bg-[#07070c] pb-16 pt-12 sm:pb-20 sm:pt-16 lg:pb-24 lg:pt-20">
          {/* Background 3D Server Towers & Radiant Violet Atmosphere */}
          <div className="pointer-events-none absolute inset-0">
            {activeHeroImage && (
              <img
                src={activeHeroImage}
                alt="Curriculum Server enterprise violet server infrastructure"
                referrerPolicy="no-referrer"
                onError={() => setHeroImageError(true)}
                className="h-full w-full object-cover object-center opacity-75"
              />
            )}
            {/* Center dark radial vignette for crisp centered headline legibility */}
            <div
              className="absolute inset-0"
              style={{
                background:
                  'radial-gradient(ellipse 56% 64% at 50% 42%, rgba(7,7,12,0.88) 0%, rgba(7,7,12,0.45) 68%, rgba(7,7,12,0.75) 100%)'
              }}
            />
            <div className="absolute inset-x-0 bottom-0 h-40 bg-gradient-to-t from-[#07070c] to-transparent" />
          </div>

          <div className="relative z-10 mx-auto max-w-5xl px-5 text-center sm:px-6 lg:px-8">
            {/* Violet Shield Badge */}
            <div className="inline-flex items-center gap-2 rounded-full border border-[#a855f7]/50 bg-gradient-to-r from-[#5b21b6]/80 via-[#7c3aed]/75 to-[#6d28d9]/80 px-4 py-1.5 text-[11px] font-bold tracking-wider text-purple-50 shadow-[0_0_24px_-4px_rgba(139,61,255,0.75)] backdrop-blur-sm">
              <Shield className="h-3.5 w-3.5 shrink-0 text-white" />
              <span>{heroConfig.badgeText}</span>
            </div>

            {/* Bold Centered Display Headline */}
            <h1
              aria-label={heroConfig.headline}
              className="mx-auto mt-7 max-w-4xl text-4xl font-extrabold tracking-tight text-white sm:text-5xl lg:text-[60px] lg:leading-[1.07]"
            >
              {renderHeadlineWithAccent(heroConfig.headline)}
            </h1>

            {/* Subtitle */}
            <p className="mx-auto mt-5 max-w-2xl text-base leading-relaxed text-slate-200/90 sm:text-lg">
              {heroConfig.subheadline}
            </p>

            {/* Dual Rounded Pill CTAs */}
            <div className="mt-8 flex flex-wrap items-center justify-center gap-4">
              <button
                type="button"
                onClick={() => onGetStarted()}
                className="inline-flex items-center justify-center gap-2 rounded-full bg-gradient-to-r from-[#7c3aed] via-[#8b3dff] to-[#9333ea] px-8 py-3.5 text-sm font-bold text-white shadow-[0_0_32px_-4px_rgba(139,61,255,0.85)] transition hover:brightness-110 sm:text-base"
              >
                <span>{heroConfig.primaryCtaLabel || 'Get Started →'}</span>
              </button>
              <a
                href="#products"
                className="inline-flex items-center justify-center gap-2 rounded-full border border-[#8b3dff]/60 bg-[#120b24]/80 px-8 py-3.5 text-sm font-semibold text-white backdrop-blur-sm transition hover:border-[#c084fc] hover:bg-[#1a1034] sm:text-base"
              >
                <span>{heroConfig.secondaryCtaLabel || 'Explore Platform Modules'}</span>
              </a>
            </div>

            {/* Quiet Supporting Note flanked by hairlines */}
            {heroConfig.supportingNote && (
              <div className="mt-6 flex items-center justify-center gap-3 text-xs font-medium text-slate-300/90">
                <span className="h-px w-8 bg-slate-600/70" />
                <span>{heroConfig.supportingNote}</span>
                <span className="h-px w-8 bg-slate-600/70" />
              </div>
            )}

            {/* Glassmorphic 3-Column Trust Strip */}
            <div className="mx-auto mt-10 grid max-w-4xl grid-cols-1 divide-y divide-white/10 rounded-2xl border border-[#8b3dff]/35 bg-[#120c24]/78 px-4 py-5 shadow-[0_0_45px_-12px_rgba(139,61,255,0.45)] backdrop-blur-xl sm:grid-cols-3 sm:divide-x sm:divide-y-0">
              {trustHighlights.slice(0, 3).map((item, idx) => (
                <div
                  key={`${item.label}-${idx}`}
                  className="flex items-center justify-center gap-3.5 px-4 py-3 sm:py-1"
                >
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#8b3dff]/15 ring-1 ring-[#a855f7]/35">
                    {getTrustIcon(idx)}
                  </div>
                  <div className="text-left">
                    <div className="text-lg font-extrabold text-white">{item.label}</div>
                    <div className="text-xs text-slate-300">{item.sublabel}</div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </section>

        {/* Section 1: Everything your institution needs, in one place (Product Ecosystem Cards) */}
        <section id="products" className="relative bg-[#07070c] py-16 sm:py-20">
          <div className="mx-auto max-w-7xl px-5 sm:px-6 lg:px-8">
            <div className="mx-auto max-w-4xl text-center">
              <div className="flex items-center justify-center gap-4">
                <span className="hidden h-[2px] w-16 rounded-full bg-gradient-to-r from-transparent to-[#8b3dff] sm:block sm:w-24" />
                <h2 className="text-2xl font-extrabold tracking-tight text-white sm:text-4xl">
                  {productSection.title || 'Everything your institution needs, in one place'}
                </h2>
                <span className="hidden h-[2px] w-16 rounded-full bg-gradient-to-l from-transparent to-[#8b3dff] sm:block sm:w-24" />
              </div>
              {productSection.subtitle && (
                <p className="mx-auto mt-3 max-w-2xl text-sm text-slate-400 sm:text-base">
                  {productSection.subtitle}
                </p>
              )}
            </div>

            {/* Sleek Horizontal Violet-Bordered Product Cards matching Mockup */}
            <div className="mt-12 grid gap-5 md:grid-cols-2 lg:grid-cols-3">
              {productItems.map((item) => {
                const lower = `${item.id} ${item.title}`.toLowerCase();
                const isFlow = lower.includes('flow');
                const isTeachers = lower.includes('teacher');
                const isCbt = lower.includes('cbt') || lower.includes('exam') || lower.includes('assessment');
                const isAnalytics = lower.includes('policy') || lower.includes('analytics');
                const isScme = lower.includes('scme');

                let ctaLabel = 'Configure Platform';
                let handleCardAction = () => {
                  const el = document.getElementById('estimator');
                  el?.scrollIntoView({ behavior: 'smooth' });
                };

                if (isFlow) {
                  ctaLabel = 'Explore Curriculum Flow';
                  handleCardAction = onExploreFlow;
                } else if (isTeachers) {
                  ctaLabel = 'Explore Teachers Suite';
                  handleCardAction = () => {
                    const el = document.getElementById('teachers-suite');
                    el?.scrollIntoView({ behavior: 'smooth' });
                  };
                } else if (isCbt) {
                  ctaLabel = 'See Exam Features';
                  handleCardAction = () => onGetStarted(null);
                } else if (isAnalytics) {
                  ctaLabel = 'Explore Analytics';
                  handleCardAction = () => onGetStarted(null);
                } else if (isScme) {
                  ctaLabel = 'View Security Controls';
                  handleCardAction = () => {
                    const el = document.getElementById('security');
                    el?.scrollIntoView({ behavior: 'smooth' });
                  };
                }

                return (
                  <article
                    key={item.id}
                    className={
                      isTeachers
                        ? 'group flex flex-col justify-between rounded-2xl border border-[#a855f7]/65 bg-gradient-to-br from-[#1b1036] via-[#130c26] to-[#0d0a1a] p-6 shadow-[0_0_32px_-12px_rgba(168,85,247,0.55)] transition hover:border-[#c084fc]'
                        : 'group flex flex-col justify-between rounded-2xl border border-[#8b3dff]/35 bg-gradient-to-br from-[#140e28]/90 to-[#0c0a17] p-6 transition hover:border-[#a855f7]/70 hover:shadow-[0_0_28px_-12px_rgba(139,61,255,0.45)]'
                    }
                  >
                    <div>
                      <div className="flex items-start justify-between gap-4">
                        <div className="flex items-center gap-3.5">
                          <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-[#8b3dff] to-[#6d28d9] shadow-lg shadow-[#8b3dff]/30">
                            {getProductIcon(item.id, item.title)}
                          </span>
                          <div>
                            <h3 className="text-lg font-extrabold text-white">{item.title}</h3>
                            {item.badge && (
                              <span className="mt-0.5 inline-block text-[11px] font-semibold text-[#c084fc]">
                                {item.badge}
                              </span>
                            )}
                          </div>
                        </div>

                        <button
                          type="button"
                          data-canonical-destination={isFlow ? CANONICAL_LANDING_URLS.FLOW : undefined}
                          onClick={handleCardAction}
                          aria-label={ctaLabel}
                          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-[#8b3dff]/45 bg-[#8b3dff]/15 text-[#c084fc] transition group-hover:border-[#a855f7] group-hover:bg-[#8b3dff] group-hover:text-white"
                        >
                          <ArrowRight className="h-4 w-4" />
                        </button>
                      </div>

                      <p className="mt-4 text-sm leading-relaxed text-slate-300">
                        {item.description}
                      </p>
                    </div>

                    <div className="mt-5 border-t border-white/10 pt-4">
                      {isFlow ? (
                        <button
                          type="button"
                          data-canonical-destination={CANONICAL_LANDING_URLS.FLOW}
                          onClick={handleCardAction}
                          className="inline-flex items-center gap-1.5 text-xs font-bold text-[#c084fc] transition hover:text-white"
                        >
                          <span>{ctaLabel}</span>
                          <ArrowRight className="h-3.5 w-3.5" />
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={handleCardAction}
                          className="inline-flex items-center gap-1.5 text-xs font-bold text-[#c084fc] transition hover:text-white"
                        >
                          <span>{ctaLabel}</span>
                          <ArrowRight className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          </div>
        </section>

        {/* Section 2: Teachers Suite Platform Spotlight */}
        <section
          id="teachers-suite"
          className="border-t border-white/10 bg-gradient-to-b from-[#0d091c] to-[#07070c] py-20"
        >
          <div className="mx-auto max-w-7xl px-5 sm:px-6 lg:grid lg:grid-cols-12 lg:items-center lg:gap-12 lg:px-8">
            <div className="lg:col-span-6">
              <div className="inline-flex items-center gap-2 rounded-full border border-[#a855f7]/45 bg-[#8b3dff]/15 px-3.5 py-1 text-xs font-bold uppercase tracking-wider text-[#d8b4fe]">
                <Sparkles className="h-3.5 w-3.5" />
                <span>{teachersSection.eyebrow || 'Teachers Suite'}</span>
              </div>
              <h2 className="mt-4 text-3xl font-extrabold tracking-tight text-white sm:text-4xl">
                {teachersSection.title ||
                  'Empower every educator with a portable, curriculum-grounded studio'}
              </h2>
              <p className="mt-4 text-base leading-relaxed text-slate-300">
                {teachersSection.subtitle}
              </p>

              <div className="mt-7 space-y-4">
                {teachersItems.map((item, idx) => (
                  <div
                    key={item.id}
                    className="flex items-start gap-3.5 rounded-xl border border-white/10 bg-[#120d24]/80 p-4"
                  >
                    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[#8b3dff]/20 text-[#c084fc] ring-1 ring-[#a855f7]/35">
                      {idx === 0 ? (
                        <FileText className="h-4 w-4" />
                      ) : idx === 1 ? (
                        <Send className="h-4 w-4" />
                      ) : (
                        <Mic className="h-4 w-4" />
                      )}
                    </span>
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-sm font-bold text-white">{item.title}</h3>
                        {item.badge && (
                          <span className="rounded-full bg-[#8b3dff]/25 px-2 py-0.5 text-[10px] font-semibold text-purple-200">
                            {item.badge}
                          </span>
                        )}
                      </div>
                      <p className="mt-1 text-xs leading-relaxed text-slate-300 sm:text-sm">
                        {item.description}
                      </p>
                    </div>
                  </div>
                ))}
              </div>

              <div className="mt-8 flex flex-wrap items-center gap-3.5">
                <button
                  type="button"
                  onClick={() => onGetStarted(null)}
                  className="inline-flex items-center gap-2 rounded-full bg-gradient-to-r from-[#7c3aed] to-[#9333ea] px-7 py-3 text-sm font-bold text-white shadow-[0_0_24px_-4px_rgba(139,61,255,0.75)] transition hover:brightness-110"
                >
                  <span>{teachersSection.ctaLabel || 'Enable Teachers Suite'}</span>
                  <ArrowRight className="h-4 w-4" />
                </button>
                <a
                  href="#pricing"
                  className="inline-flex items-center gap-2 rounded-full border border-[#8b3dff]/45 bg-white/5 px-6 py-3 text-sm font-semibold text-purple-100 transition hover:border-[#a855f7] hover:bg-white/10"
                >
                  <span>Compare Institutional &amp; Educator Plans</span>
                </a>
              </div>
            </div>

            {/* Teachers Suite Architecture Overview Card */}
            <div className="mt-10 lg:col-span-6 lg:mt-0">
              <div className="rounded-2xl border border-[#8b3dff]/40 bg-[#110c22] p-6 shadow-2xl shadow-purple-950/60">
                <div className="flex items-center justify-between border-b border-white/10 pb-4">
                  <div className="flex items-center gap-3">
                    <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-br from-[#8b3dff] to-[#6d28d9] text-white">
                      <BookOpenCheck className="h-5 w-5" />
                    </span>
                    <div>
                      <div className="text-sm font-bold text-white">Teachers Suite + Curriculum Flow Bridge</div>
                      <div className="text-xs text-slate-400">Private Educator Preparation · Controlled Class Publishing</div>
                    </div>
                  </div>
                  <span className="rounded-full bg-emerald-500/15 px-2.5 py-1 text-[11px] font-semibold text-emerald-300">
                    Active Module
                  </span>
                </div>

                <div className="mt-5 grid gap-4 sm:grid-cols-2">
                  <div className="rounded-xl border border-[#8b3dff]/25 bg-[#0b0818] p-4">
                    <div className="text-xs font-bold uppercase tracking-wide text-[#c084fc]">
                      Teacher Private Space
                    </div>
                    <ul className="mt-3 space-y-2 text-xs text-slate-300">
                      <li className="flex items-center gap-2">
                        <CheckCircle2 className="h-3.5 w-3.5 text-[#a855f7]" />
                        <span>NERDC 2026 lesson note drafts</span>
                      </li>
                      <li className="flex items-center gap-2">
                        <CheckCircle2 className="h-3.5 w-3.5 text-[#a855f7]" />
                        <span>Voice dictation &amp; personal files</span>
                      </li>
                      <li className="flex items-center gap-2">
                        <CheckCircle2 className="h-3.5 w-3.5 text-[#a855f7]" />
                        <span>Stays private from school admins</span>
                      </li>
                    </ul>
                  </div>

                  <div className="rounded-xl border border-emerald-500/25 bg-[#08171c] p-4">
                    <div className="text-xs font-bold uppercase tracking-wide text-emerald-300">
                      Published to School Class
                    </div>
                    <ul className="mt-3 space-y-2 text-xs text-slate-300">
                      <li className="flex items-center gap-2">
                        <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
                        <span>Verified student study handouts</span>
                      </li>
                      <li className="flex items-center gap-2">
                        <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
                        <span>Class homework &amp; grading sync</span>
                      </li>
                      <li className="flex items-center gap-2">
                        <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
                        <span>Instant parent portal visibility</span>
                      </li>
                    </ul>
                  </div>
                </div>

                <div className="mt-4 rounded-xl border border-white/10 bg-[#17112e] p-4 text-xs text-slate-300">
                  <strong className="text-white">Flexible adoption:</strong> Institutions can bundle Teachers Suite for all faculty during onboarding, or individual teachers can activate a personal termly plan directly.
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Section 3: Interactive Smart Sizing Estimator */}
        <section id="estimator" className="border-t border-white/10 bg-[#07070c] py-20">
          <div className="mx-auto max-w-6xl px-5 sm:px-6 lg:px-8">
            <div className="mx-auto max-w-3xl text-center">
              <p className="text-xs font-bold uppercase tracking-widest text-[#a855f7]">
                Smart Sizing Estimator
              </p>
              <h2 className="mt-2 text-3xl font-extrabold tracking-tight text-white sm:text-4xl">
                Right-sized for your school
              </h2>
              <p className="mt-3 text-sm text-slate-400 sm:text-base">
                Adjust your student population and platform modules to preview your recommended Curriculum Server deployment.
              </p>
            </div>

            <div className="mt-10 grid gap-8 rounded-3xl border border-[#8b3dff]/35 bg-[#100b20] p-6 sm:p-8 lg:grid-cols-12">
              <div className="space-y-6 lg:col-span-7">
                <div>
                  <div className="flex items-center justify-between text-sm">
                    <label htmlFor="cs-student-slider" className="font-semibold text-white">
                      Estimated Student Population
                    </label>
                    <span className="rounded-full bg-[#8b3dff]/20 px-3 py-1 font-bold text-[#d8b4fe]">
                      {studentCount.toLocaleString()} students
                    </span>
                  </div>
                  <input
                    id="cs-student-slider"
                    type="range"
                    min={100}
                    max={3000}
                    step={50}
                    value={studentCount}
                    onChange={(e) => setStudentCount(Number(e.target.value))}
                    className="mt-3 h-2 w-full cursor-pointer appearance-none rounded-lg bg-slate-800 accent-[#9333ea]"
                  />
                  <div className="mt-1.5 flex justify-between text-xs text-slate-400">
                    <span>100</span>
                    <span>1,000</span>
                    <span>2,000</span>
                    <span>3,000+</span>
                  </div>
                </div>

                <div>
                  <div className="text-sm font-semibold text-white">Select Optional Platform Modules</div>
                  <div className="mt-3 flex flex-wrap gap-2.5">
                    {['Teachers Suite', 'CBT Exam Engine', 'Policy & Analytics', 'Dedicated Private Server'].map(
                      (addon) => {
                        const active = selectedAddons.includes(addon);
                        return (
                          <button
                            key={addon}
                            type="button"
                            onClick={() => toggleAddon(addon)}
                            className={
                              active
                                ? 'rounded-full border border-[#a855f7] bg-[#8b3dff]/25 px-4 py-2 text-xs font-bold text-white'
                                : 'rounded-full border border-white/15 bg-white/5 px-4 py-2 text-xs font-medium text-slate-300 transition hover:border-[#8b3dff]/50 hover:text-white'
                            }
                          >
                            {active ? '✓ ' : '+ '}
                            {addon}
                          </button>
                        );
                      }
                    )}
                  </div>
                </div>

                <div>
                  <div className="text-sm font-semibold text-white">Preferred Ownership Model</div>
                  <div className="mt-3 grid grid-cols-2 gap-3">
                    <button
                      type="button"
                      onClick={() => setOwnershipModel('subscription')}
                      className={
                        ownershipModel === 'subscription'
                          ? 'rounded-xl border border-[#a855f7] bg-[#8b3dff]/20 p-3.5 text-left text-white'
                          : 'rounded-xl border border-white/10 bg-[#0b0817] p-3.5 text-left text-slate-300 hover:border-white/25'
                      }
                    >
                      <div className="text-xs font-bold">Standard Subscription</div>
                      <div className="mt-0.5 text-[11px] text-slate-400">Monthly or annual managed billing</div>
                    </button>
                    <button
                      type="button"
                      onClick={() => setOwnershipModel('lease_to_own')}
                      className={
                        ownershipModel === 'lease_to_own'
                          ? 'rounded-xl border border-[#a855f7] bg-[#8b3dff]/20 p-3.5 text-left text-white'
                          : 'rounded-xl border border-white/10 bg-[#0b0817] p-3.5 text-left text-slate-300 hover:border-white/25'
                      }
                    >
                      <div className="text-xs font-bold">Lease-to-Own</div>
                      <div className="mt-0.5 text-[11px] text-slate-400">Build equity &amp; own outright</div>
                    </button>
                  </div>
                </div>
              </div>

              <div className="flex flex-col justify-between rounded-2xl border border-[#a855f7]/45 bg-gradient-to-b from-[#1b1136] to-[#0d091d] p-6 lg:col-span-5">
                <div>
                  <span className="inline-flex rounded-full bg-[#8b3dff]/25 px-3 py-1 text-xs font-bold text-[#e9d5ff]">
                    Recommended Configuration
                  </span>
                  <h3 className="mt-3 text-2xl font-extrabold text-white">
                    {recommendedSetup.tier}
                  </h3>
                  <p className="mt-1 text-xs font-semibold text-[#c084fc]">
                    {recommendedSetup.hosting} ·{' '}
                    {ownershipModel === 'lease_to_own' ? 'Lease-to-Own Path' : 'Managed Subscription'}
                  </p>
                  <p className="mt-3 text-sm leading-relaxed text-slate-300">
                    {recommendedSetup.description}
                  </p>

                  <div className="mt-4 border-t border-white/10 pt-4">
                    <div className="text-xs font-semibold text-slate-400">Included Core + Add-Ons</div>
                    <ul className="mt-2 space-y-1.5 text-xs text-slate-200">
                      <li className="flex items-center gap-2">
                        <CheckCircle2 className="h-3.5 w-3.5 text-[#a855f7]" />
                        <span>Curriculum Flow School Workspace + SCME Security</span>
                      </li>
                      {selectedAddons.map((addon) => (
                        <li key={addon} className="flex items-center gap-2">
                          <CheckCircle2 className="h-3.5 w-3.5 text-[#a855f7]" />
                          <span>{addon}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => onGetStarted(null)}
                  className="mt-6 inline-flex w-full items-center justify-center gap-2 rounded-full bg-gradient-to-r from-[#7c3aed] to-[#9333ea] px-6 py-3.5 text-sm font-bold text-white shadow-[0_0_24px_-4px_rgba(139,61,255,0.75)] transition hover:brightness-110"
                >
                  <span>Start with this Setup</span>
                  <ArrowRight className="h-4 w-4" />
                </button>
              </div>
            </div>
          </div>
        </section>

        {/* Section 4: Security, Infrastructure & 3-Step Launch */}
        <section id="security" className="border-t border-white/10 bg-[#0b0816] py-20">
          <div className="mx-auto max-w-6xl px-5 sm:px-6 lg:px-8">
            <div className="mx-auto max-w-3xl text-center">
              <p className="text-xs font-bold uppercase tracking-widest text-[#a855f7]">
                {securitySection.eyebrow || 'Security & Infrastructure'}
              </p>
              <h2 className="mt-2 text-3xl font-extrabold tracking-tight text-white sm:text-4xl">
                {securitySection.title || 'Strict school isolation engineered for institutional trust'}
              </h2>
              <p className="mt-3 text-sm text-slate-400 sm:text-base">
                {securitySection.subtitle}
              </p>
            </div>

            <div className="mt-12 grid gap-6 md:grid-cols-3">
              {securityItems.map((pillar) => (
                <div
                  key={pillar.id}
                  className="rounded-2xl border border-white/10 bg-[#120d24] p-6"
                >
                  <ShieldCheck className="h-6 w-6 text-[#a855f7]" />
                  <h3 className="mt-4 text-lg font-bold text-white">{pillar.title}</h3>
                  <p className="mt-2 text-sm leading-relaxed text-slate-300">
                    {pillar.description}
                  </p>
                </div>
              ))}
            </div>

            {/* 3-Step Launch Band */}
            <div className="mt-16 rounded-3xl border border-[#8b3dff]/25 bg-[#0f0b1d] p-7 sm:p-10">
              <div className="text-center">
                <p className="text-xs font-bold uppercase tracking-widest text-[#a855f7]">
                  Fast Institutional Onboarding
                </p>
                <h3 className="mt-2 text-2xl font-extrabold text-white sm:text-3xl">
                  Up and running in days
                </h3>
              </div>

              <div className="mt-8 grid gap-6 md:grid-cols-3">
                {[
                  {
                    step: '01',
                    title: 'Register Your School',
                    body: 'Choose your suites—Curriculum Flow, Teachers Suite, and CBT Exams—and submit your school details.'
                  },
                  {
                    step: '02',
                    title: 'Automated Private Setup',
                    body: 'Your isolated school workspace, domain address, and security keys are prepared automatically.'
                  },
                  {
                    step: '03',
                    title: 'Invite Staff & Families',
                    body: 'Proprietors, teachers, bursars, parents, and students sign in immediately with clear role boundaries.'
                  }
                ].map((item) => (
                  <div key={item.step} className="rounded-2xl border border-white/10 bg-[#16102c] p-5">
                    <span className="text-xs font-extrabold tracking-widest text-[#a855f7]">
                      STEP {item.step}
                    </span>
                    <h4 className="mt-2 text-base font-bold text-white">{item.title}</h4>
                    <p className="mt-1.5 text-sm text-slate-400">{item.body}</p>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </section>

        {/* Section 5: Pricing */}
        <section
          id="pricing"
          data-pricing-state={hasPublishedCatalog ? 'published' : 'custom_quote'}
          className="border-t border-white/10 bg-[#07070c] py-20"
        >
          {hasPublishedCatalog ? (
            <div className="mx-auto max-w-6xl px-5 sm:px-6 lg:px-8">
              <div className="text-center">
                <p className="text-xs font-bold uppercase tracking-widest text-[#a855f7]">Pricing</p>
                <h2 className="mt-2 text-3xl font-extrabold tracking-tight text-white sm:text-4xl">
                  Transparent institutional plans
                </h2>
                <p className="mx-auto mt-3 max-w-2xl text-sm text-slate-400">
                  Choose Standard Institutional subscriptions, Lease-to-Own ownership plans, or Teachers Suite educator access.
                </p>

                <div className="mt-6 inline-flex rounded-full border border-white/15 bg-[#120d24] p-1">
                  <button
                    type="button"
                    onClick={() => setBillingCycle('monthly')}
                    className={
                      billingCycle === 'monthly'
                        ? 'rounded-full bg-[#8b3dff] px-4 py-1.5 text-xs font-bold text-white'
                        : 'rounded-full px-4 py-1.5 text-xs font-semibold text-slate-300'
                    }
                  >
                    Monthly
                  </button>
                  <button
                    type="button"
                    onClick={() => setBillingCycle('yearly')}
                    className={
                      billingCycle === 'yearly'
                        ? 'rounded-full bg-[#8b3dff] px-4 py-1.5 text-xs font-bold text-white'
                        : 'rounded-full px-4 py-1.5 text-xs font-semibold text-slate-300'
                    }
                  >
                    Annual (Save)
                  </button>
                </div>
              </div>

              <div className="mt-10 grid gap-6 md:grid-cols-3">
                {publishedPlans.map((plan) => {
                  const monthlyEq =
                    billingCycle === 'yearly'
                      ? plan.pricing.yearlyMonthlyEquivalentNgn
                      : billingCycle === 'monthly'
                        ? plan.pricing.monthlyNgn
                        : plan.pricing.leaseToOwnMonthlyNgn;
                  const annualTotal = billingCycle === 'yearly' ? plan.pricing.yearlyNgn : null;
                  const isCycleUnavailable = !plan.isCustomQuote && monthlyEq === null && annualTotal === null;

                  return (
                    <div
                      key={plan.planId}
                      className="flex flex-col justify-between rounded-2xl border border-[#8b3dff]/35 bg-[#110c22] p-6"
                    >
                      <div>
                        <div className="flex items-center justify-between gap-2">
                          <h3 className="text-lg font-extrabold text-white">{plan.name}</h3>
                          {plan.badgeText && (
                            <span className="rounded-full bg-[#8b3dff]/25 px-2.5 py-0.5 text-[10px] font-bold text-purple-200">
                              {plan.badgeText}
                            </span>
                          )}
                        </div>
                        <p className="mt-1 text-xs text-slate-400">{plan.description}</p>

                        <div className="mt-5">
                          {plan.isCustomQuote ? (
                            <div className="text-3xl font-extrabold text-white">
                              Custom
                              {plan.customPriceCaption && (
                                <span className="mt-1 block text-xs font-normal text-slate-400">
                                  {plan.customPriceCaption}
                                </span>
                              )}
                            </div>
                          ) : isCycleUnavailable ? (
                            <div className="text-sm font-semibold text-amber-300">
                              Unavailable on this cycle
                            </div>
                          ) : (
                            <div>
                              <div className="text-3xl font-extrabold text-white">
                                {monthlyEq !== null ? formatNgn(monthlyEq, plan.currency) : formatNgn(annualTotal!, plan.currency)}
                                <span className="text-xs font-normal text-slate-400">
                                  {monthlyEq !== null ? '/month' : '/year'}
                                </span>
                              </div>
                              {annualTotal !== null && (
                                <p className="mt-1 text-xs text-slate-400">
                                  Billed {formatNgn(annualTotal, plan.currency)} annually
                                </p>
                              )}
                            </div>
                          )}
                        </div>

                        <ul className="mt-5 space-y-2 text-xs text-slate-300">
                          {(plan.features || []).map((hl) => (
                            <li key={hl} className="flex items-start gap-2">
                              <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#a855f7]" />
                              <span>{hl}</span>
                            </li>
                          ))}
                        </ul>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleSelectPublishedPlan(plan)}
                        className="mt-6 w-full rounded-full bg-[#8b3dff] px-5 py-3 text-sm font-bold text-white transition hover:bg-[#a855f7]"
                      >
                        {plan.ctaLabel || `Select ${plan.name}`}
                      </button>
                    </div>
                  );
                })}
              </div>

              <div className="mt-10 text-center">
                <button
                  type="button"
                  onClick={() => onGetStarted(null)}
                  className="inline-flex rounded-full border border-[#8b3dff]/55 bg-[#120b24] px-7 py-3 text-sm font-semibold text-white transition hover:border-[#a855f7]"
                >
                  Request a Custom Quote
                </button>
              </div>
            </div>
          ) : (
            <div className="mx-auto max-w-4xl px-5 text-center sm:px-6">
              <div className="rounded-3xl border border-[#8b3dff]/40 bg-gradient-to-b from-[#1a1036] to-[#0e0a1d] p-8 shadow-[0_0_45px_-14px_rgba(139,61,255,0.45)] sm:p-12">
                <p className="text-xs font-bold uppercase tracking-widest text-[#c084fc]">
                  Pricing &amp; Ownership
                </p>
                <h2 className="mt-2 text-3xl font-extrabold tracking-tight text-white">
                  Flexible plans that grow with you
                </h2>
                <p className="mx-auto mt-4 max-w-2xl text-sm leading-relaxed text-slate-300 sm:text-base">
                  Whether you are a single-campus academy on our <strong>Standard Institutional</strong> tier, an educator subscribing to <strong>Teachers Suite</strong>, or a state education board choosing our <strong>Lease-to-Own</strong> model to own your platform outright over time, every plan scales cleanly with your needs.
                </p>
                <div className="mt-8 flex flex-wrap items-center justify-center gap-3.5">
                  <button
                    type="button"
                    onClick={() => onGetStarted()}
                    className="inline-flex rounded-full bg-gradient-to-r from-[#7c3aed] to-[#9333ea] px-8 py-3.5 text-sm font-bold text-white shadow-[0_0_28px_-4px_rgba(139,61,255,0.75)] transition hover:brightness-110 sm:text-base"
                  >
                    Request a Custom Quote
                  </button>
                </div>
                <p className="mt-4 text-xs text-slate-400">
                  Tailored to your student count, Teachers Suite seats, and selected modules.
                </p>
              </div>
            </div>
          )}
        </section>

        {/* Section 6: FAQ */}
        <section id="faq" className="border-t border-white/10 bg-[#0b0816] py-20">
          <div className="mx-auto max-w-3xl px-5 sm:px-6">
            <div className="text-center">
              <p className="text-xs font-bold uppercase tracking-widest text-[#a855f7]">
                {faqSection.eyebrow || 'FAQ'}
              </p>
              <h2 className="mt-2 text-3xl font-extrabold tracking-tight text-white">
                {faqSection.title || 'Frequently Asked Questions'}
              </h2>
            </div>

            <div className="mt-10 space-y-3">
              {faqItems.map((faq, idx) => (
                <details
                  key={faq.id}
                  open={idx === 0}
                  className="group rounded-2xl border border-white/10 bg-[#120d24] p-5"
                >
                  <summary className="flex cursor-pointer list-none items-center justify-between gap-4 font-bold text-white">
                    <span>{faq.title}</span>
                    <ArrowRight className="h-4 w-4 shrink-0 text-[#a855f7] transition-transform group-open:rotate-90" />
                  </summary>
                  <p className="mt-3 text-sm leading-relaxed text-slate-300">
                    {faq.description}
                  </p>
                </details>
              ))}
            </div>
          </div>
        </section>

        {/* Section 7: Closing CTA */}
        <section id="get-started" className="border-t border-white/10 bg-[#07070c] py-20">
          <div className="mx-auto max-w-3xl px-5 text-center sm:px-6">
            <p className="text-xs font-bold uppercase tracking-widest text-[#a855f7]">
              {closingSection.eyebrow || 'Get Started'}
            </p>
            <h2 className="mt-2 text-3xl font-extrabold tracking-tight text-white sm:text-4xl">
              {closingSection.title || 'Ready to modernize your institution?'}
            </h2>
            <p className="mt-3 text-slate-300">
              {closingSection.subtitle ||
                "Launch a secure, NERDC-aligned digital campus built for your school's future."}
            </p>
            <div className="mt-8 flex flex-col items-center justify-center gap-3.5 sm:flex-row">
              <button
                type="button"
                onClick={() => onGetStarted()}
                className="w-full rounded-full bg-gradient-to-r from-[#7c3aed] to-[#9333ea] px-8 py-3.5 text-base font-bold text-white shadow-[0_0_28px_-4px_rgba(139,61,255,0.8)] transition hover:brightness-110 sm:w-auto"
              >
                {closingSection.ctaLabel || 'Get Started Now →'}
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
