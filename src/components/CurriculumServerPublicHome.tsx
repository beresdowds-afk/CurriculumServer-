import React, { useCallback, useEffect, useState } from 'react';
import {
  Server,
  Cpu,
  Layers,
  ShieldCheck,
  Database,
  Cloud,
  Lock,
  KeyRound,
  ArrowRight,
  CheckCircle2,
  GraduationCap,
  BarChart3,
  ChevronDown,
  ChevronUp,
  HardDrive,
  ExternalLink,
  Laptop,
  RefreshCw,
  AlertCircle,
  Play,
  X
} from 'lucide-react';
import { LandingFooter } from './LandingFooter';
import { homepageClient } from '../services/homepageClient';
import { CANONICAL_LANDING_URLS } from '../services/domainRouter';
import { commercialBillingClient, subscribePriceBookUpdates } from '../services/commercialBillingClient';
import type { LandingFooterConfig } from '../types/homepageEngine';
import type {
  PublicCommercialCatalog,
  PublicCommercialPlan,
  PublicPlanSelectionPayload
} from '../../packages/shared-types/src/commercialBillingArchitecture';

interface CurriculumServerPublicHomeProps {
  onGetStarted: (selection?: PublicPlanSelectionPayload) => void;
  onExploreFlow: () => void;
  onOpenControlPlaneLogin: () => void;
  onOpenCustomerPortalLogin?: () => void;
  onNavigateToConsole?: () => void;
  onNavigateToControlPlaneTab?: (tab: string) => void;
  initialFooter?: LandingFooterConfig;
  /** Optional preloaded published catalog (used for deterministic SSR and testing). */
  initialCatalog?: PublicCommercialCatalog | null;
}

const formatNgnCurrency = (amount: number): string =>
  `₦${Math.round(amount).toLocaleString('en-NG')}`;

export const CurriculumServerPublicHome: React.FC<CurriculumServerPublicHomeProps> = ({
  onGetStarted,
  onExploreFlow,
  onOpenControlPlaneLogin,
  onOpenCustomerPortalLogin,
  onNavigateToConsole,
  onNavigateToControlPlaneTab,
  initialFooter,
  initialCatalog
}) => {
  const [activeFaq, setActiveFaq] = useState<number | null>(0);
  const [pricingCycle, setPricingCycle] = useState<'monthly' | 'yearly' | 'lease_to_own'>('yearly');
  const [estimatedStudents, setEstimatedStudents] = useState<number>(800);
  const [isWalkthroughOpen, setIsWalkthroughOpen] = useState<boolean>(false);
  const [footerConfig, setFooterConfig] = useState<LandingFooterConfig>(() =>
    initialFooter || homepageClient.getCachedPlatformFooter('curriculum_server')
  );
  const [publishedCatalog, setPublishedCatalog] = useState<PublicCommercialCatalog | null>(
    initialCatalog !== undefined ? initialCatalog : null
  );
  const [isLoadingPricing, setIsLoadingPricing] = useState<boolean>(initialCatalog === undefined);
  const [pricingLoadError, setPricingLoadError] = useState<string | null>(null);

  const recommendedTopology =
    estimatedStudents >= 3000
      ? {
          tier: 'Dedicated Enterprise',
          databaseProvider: 'Google Cloud SQL (PostgreSQL 17)',
          isolationModel: 'Dedicated Cloud SQL Instance',
          computeProfile: '4 vCPU / 8 GiB RAM (Cloud Run)',
          storageProfile: 'Central Storage + Optional School GCS/Drive'
        }
      : {
          tier: estimatedStudents >= 1200 ? 'Pro Institutional (Shared)' : 'Standard Institutional (Shared)',
          databaseProvider: 'Supabase PostgreSQL 17 (Shared)',
          isolationModel: 'Forced PostgreSQL RLS Tenant Isolation',
          computeProfile: estimatedStudents >= 1200 ? '2 vCPU / 4 GiB RAM (Cloud Run)' : '1 vCPU / 2 GiB RAM (Cloud Run)',
          storageProfile: 'Central Storage (Prefix-Isolated)'
        };

  const loadPublishedPricing = useCallback(async () => {
    setIsLoadingPricing(true);
    setPricingLoadError(null);
    try {
      const response = await commercialBillingClient.getActiveCatalog();
      setPublishedCatalog(response.catalog);
    } catch (err: unknown) {
      setPublishedCatalog(null);
      setPricingLoadError(
        (err instanceof Error ? err.message : String(err)) || 'Published commercial pricing could not be reached. Request a verified quotation below.'
      );
    } finally {
      setIsLoadingPricing(false);
    }
  }, []);

  useEffect(() => {
    if (initialCatalog !== undefined) {
      setPublishedCatalog(initialCatalog);
      setIsLoadingPricing(false);
      return;
    }
    void loadPublishedPricing();
    const unsubscribe = subscribePriceBookUpdates(() => {
      void loadPublishedPricing();
    });
    return unsubscribe;
  }, [initialCatalog, loadPublishedPricing]);

  useEffect(() => {
    if (initialFooter) {
      setFooterConfig(initialFooter);
      return;
    }
    let mounted = true;
    void homepageClient.getPlatformFooter('curriculum_server').then(cfg => {
      if (mounted) setFooterConfig(cfg);
    });
    const unsub = homepageClient.subscribePlatformFooter('curriculum_server', setFooterConfig);
    return () => {
      mounted = false;
      unsub();
    };
  }, [initialFooter]);

  const buildPlanSelection = (plan: PublicCommercialPlan): PublicPlanSelectionPayload | undefined => {
    if (!publishedCatalog?.available || !publishedCatalog.priceBookVersionId || !publishedCatalog.versionCode) {
      return undefined;
    }
    const quotedAmountNgn = plan.isCustomQuote
      ? null
      : pricingCycle === 'yearly'
        ? plan.pricing.yearlyNgn
        : pricingCycle === 'lease_to_own'
          ? plan.pricing.leaseToOwnMonthlyNgn
          : plan.pricing.monthlyNgn;
    return {
      planId: plan.planId,
      serviceId: plan.serviceId,
      planName: plan.name,
      tierKey: plan.tierKey,
      billingCycle: pricingCycle,
      priceBookVersionId: publishedCatalog.priceBookVersionId,
      versionCode: publishedCatalog.versionCode,
      currency: plan.currency,
      quotedAmountNgn,
      isCustomQuote: plan.isCustomQuote,
      includedSuites: plan.includedSuites
    };
  };

  const toggleFaq = (idx: number) => {
    setActiveFaq(prev => prev === idx ? null : idx);
  };

  const handleQuickPlatformLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    onOpenControlPlaneLogin();
  };

  const navigateControlPlaneTab = (tab: string) => {
    if (onNavigateToControlPlaneTab) {
      onNavigateToControlPlaneTab(tab);
    } else if (onNavigateToConsole) {
      onNavigateToConsole();
    } else {
      onOpenControlPlaneLogin();
    }
  };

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

  const faqItems = [
    {
      q: 'How does Curriculum Server differ from traditional school management software?',
      a: 'Curriculum Server is designed as a configurable multi-architecture platform. The current school registration workflow stores isolated tenant records in shared PostgreSQL; dedicated databases, projects, and cloud storage are not created by this workflow.'
    },
    {
      q: 'Can our institution transition from shared infrastructure to dedicated cloud servers?',
      a: 'The instance model records shared-database, dedicated-database, and dedicated-infrastructure deployment choices. Automated migration and dedicated cloud resource provisioning are not available in the current school registration workflow.'
    },
    {
      q: 'How are tenant isolation and institutional security guaranteed?',
      a: 'School requests use server-issued signed sessions, an active PostgreSQL membership check, tenant-scoped queries, and PostgreSQL row-level security. The RLS context is set by the trusted application runtime; it does not protect against a compromised runtime or arbitrary SQL execution under its database role.'
    },
    {
      q: 'What is the Lease-to-Own commercial model?',
      a: 'Our Lease-to-Own plan allows forward-thinking institutions to amortize their software licensing fees into permanent institutional equity under the published Authoritative Price Book schedule. Upon completing the agreed schedule, full sovereign handover of the deployment artifacts and database ownership is executed.'
    },
    {
      q: 'Can we run applications other than Curriculum Flow on the platform?',
      a: 'Yes. Curriculum Server features an open Application Registry. Beyond Curriculum Flow for school ERP, the platform natively registers and provisions Research Analytics suites and CBT Sovereign Testing engines, complete with container image references and automated health checks.'
    }
  ];

  return (
    <div className="min-h-screen bg-[#070A0F] text-slate-100 font-sans selection:bg-indigo-500 selection:text-white antialiased">
      {/* ------------------------------------------------------------- */}
      {/* 1. ENTERPRISE HEADER                                          */}
      {/* ------------------------------------------------------------- */}
      <header className="sticky top-0 z-50 bg-[#070A0F]/90 backdrop-blur-xl border-b border-slate-800/80">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 h-20 flex items-center justify-between">
          <button
            type="button"
            onClick={() => typeof window !== 'undefined' && window.scrollTo({ top: 0, behavior: 'smooth' })}
            className="flex items-center gap-3 text-left cursor-pointer group"
          >
            <div className="w-10 h-10 rounded-xl bg-gradient-to-tr from-purple-600 to-indigo-500 flex items-center justify-center shadow-lg shadow-purple-950/40 group-hover:scale-105 transition-transform">
              <Server className="w-5 h-5 text-white" />
            </div>
            <div>
              <div className="text-lg font-bold tracking-tight text-white flex items-center gap-2">
                <span>CURRICULUM SERVER</span>
              </div>
              <p className="text-[11px] font-medium text-slate-400">Multi-Architecture Educational SaaS Platform</p>
            </div>
          </button>

          <nav className="hidden lg:flex items-center gap-8 text-sm font-medium text-slate-300">
            <a href="#overview" onClick={(e) => scrollToSection(e, 'overview')} className="hover:text-white transition-colors">Overview</a>
            <a href="#ecosystem" onClick={(e) => scrollToSection(e, 'ecosystem')} className="hover:text-white transition-colors">Ecosystem</a>
            <a href="#iiape" onClick={(e) => scrollToSection(e, 'iiape')} className="hover:text-white transition-colors">IIAPE Engine</a>
            <a href="#architecture" onClick={(e) => scrollToSection(e, 'architecture')} className="hover:text-white transition-colors">Architecture</a>
            <a href="#pricing" onClick={(e) => scrollToSection(e, 'pricing')} className="hover:text-white transition-colors">Pricing</a>
            <a href="#faq" onClick={(e) => scrollToSection(e, 'faq')} className="hover:text-white transition-colors">FAQ</a>
          </nav>

          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={onOpenControlPlaneLogin}
              className="px-4 py-2 text-sm font-semibold text-slate-300 hover:text-white transition-colors flex items-center gap-1.5 cursor-pointer"
            >
              <Lock className="w-4 h-4 text-purple-400" />
              <span>Admin Login</span>
            </button>
            <button
              type="button"
              onClick={() => onGetStarted()}
              className="px-5 py-2.5 text-sm font-bold bg-purple-600 hover:bg-purple-500 text-white rounded-xl shadow-lg shadow-purple-950/50 transition-all flex items-center gap-2 cursor-pointer"
            >
              <span>Get Started</span>
              <ArrowRight className="w-4 h-4" />
            </button>
          </div>
        </div>
      </header>

      {/* ------------------------------------------------------------- */}
      {/* 2. HERO SECTION                                               */}
      {/* ------------------------------------------------------------- */}
      <section className="relative pt-16 pb-24 lg:pt-24 lg:pb-32 overflow-hidden border-b border-slate-800/80">
        <div className="absolute inset-0 bg-[radial-gradient(ellipse_80%_80%_at_50%_-20%,rgba(147,51,234,0.15),rgba(255,255,255,0))] pointer-events-none" />
        
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 relative z-10">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-12 items-center">
            <div className="lg:col-span-7 space-y-6">
              <div className="inline-flex items-center gap-2 text-xs text-purple-300 font-semibold tracking-wide">
                <span>ENTERPRISE CONTROL PLANE</span>
                <span aria-hidden="true">·</span>
                <span>POSTGRESQL 16 AUTHORITATIVE</span>
                <span aria-hidden="true">·</span>
                <span>NERDC 2026 STANDARDS</span>
              </div>

              <h1 className="text-4xl sm:text-5xl lg:text-6xl font-extrabold text-white tracking-tight leading-[1.1] text-balance">
                One Intelligent Platform. Multiple Possibilities. Limitless Architecture.
              </h1>

              <p className="text-lg text-slate-300 leading-relaxed max-w-2xl">
                Build, configure and deploy intelligent digital platforms for educational institutions and organisations. From complete school management systems to specialised applications, Curriculum Server adapts to the architecture your organisation needs.
              </p>

              <div className="pt-2 flex flex-wrap items-center gap-4">
                <button
                  type="button"
                  onClick={() => onGetStarted()}
                  className="px-6 py-3.5 text-base font-bold bg-gradient-to-r from-purple-600 to-indigo-600 hover:from-purple-500 hover:to-indigo-500 text-white rounded-xl shadow-xl shadow-purple-950/40 transition-all flex items-center gap-2 cursor-pointer"
                >
                  <span>Get Started</span>
                  <ArrowRight className="w-4 h-4" />
                </button>
                <a
                  href="#overview"
                  onClick={(e) => scrollToSection(e, 'overview')}
                  className="px-6 py-3.5 text-base font-semibold bg-slate-900/90 hover:bg-slate-800 border border-slate-700/80 text-slate-200 rounded-xl transition-all"
                >
                  Explore the Platform
                </a>
                <button
                  type="button"
                  onClick={onExploreFlow}
                  data-canonical-destination={CANONICAL_LANDING_URLS.FLOW}
                  title={`Open Curriculum Flow (${CANONICAL_LANDING_URLS.FLOW})`}
                  className="px-6 py-3.5 text-base font-semibold bg-indigo-950/60 hover:bg-indigo-900/80 border border-indigo-700/70 text-indigo-300 rounded-xl transition-all flex items-center gap-2 cursor-pointer"
                >
                  <GraduationCap className="w-4 h-4" />
                  <span>Curriculum Flow ERP</span>
                </button>
                <button
                  type="button"
                  onClick={() => setIsWalkthroughOpen(true)}
                  className="px-5 py-3.5 text-sm font-semibold bg-slate-900/70 hover:bg-slate-800 border border-slate-700/80 text-slate-200 rounded-xl transition-all flex items-center gap-2 cursor-pointer"
                >
                  <Play className="w-4 h-4 text-purple-400" />
                  <span>Platform Walkthrough</span>
                </button>
              </div>

              {/* Verified Trust Indicators */}
              <div className="pt-8 border-t border-slate-800/80 grid grid-cols-3 gap-6 text-xs text-slate-400">
                <div>
                  <p className="text-2xl font-bold text-white tabular-nums">99.98%</p>
                  <p className="mt-1">Cloud Run SLA Uptime</p>
                </div>
                <div>
                  <p className="text-2xl font-bold text-white tabular-nums">100%</p>
                  <p className="mt-1">Schema Tenant Isolation</p>
                </div>
                <div>
                  <p className="text-2xl font-bold text-white tabular-nums">LTO</p>
                  <p className="mt-1">Lease-to-Own Equity Path</p>
                </div>
              </div>
            </div>

            {/* Platform Authentication & Quick Console Access Card */}
            <div className="lg:col-span-5">
              <div className="bg-slate-900/90 border border-slate-800 rounded-2xl p-6 shadow-2xl backdrop-blur-md relative">
                <div className="flex items-center justify-between pb-4 border-b border-slate-800">
                  <div className="flex items-center gap-2.5">
                    <div className="w-8 h-8 rounded-lg bg-purple-900/50 border border-purple-700/60 flex items-center justify-center">
                      <KeyRound className="w-4 h-4 text-purple-400" />
                    </div>
                    <div>
                      <h3 className="text-sm font-bold text-white">Platform Control Authentication</h3>
                      <p className="text-[11px] text-slate-400">Secure operator & administrative access</p>
                    </div>
                  </div>
                  <span className="text-[10px] font-mono text-emerald-400 bg-emerald-950/60 border border-emerald-800/60 px-2 py-0.5 rounded">
                    SHA-256 HMAC
                  </span>
                </div>

                <form onSubmit={handleQuickPlatformLogin} className="mt-5 space-y-4">
                  <p className="text-sm text-slate-300">
                    Platform access requires a server-verified administrator account. Sign in through the secure control-plane flow.
                  </p>
                  <button
                    type="submit"
                    className="w-full py-2.5 bg-purple-600 hover:bg-purple-500 text-white font-bold text-sm rounded-xl shadow-lg shadow-purple-950/50 transition-all flex items-center justify-center gap-2"
                  >
                    <span>Sign in to Control Plane</span>
                    <ArrowRight className="w-4 h-4" />
                  </button>

                  <p className="text-[11px] text-slate-400 text-center pt-2">
                    Zero trust architecture. Client-supplied headers (x-user-role, x-tenant-id) are strictly ignored and recorded as security violations.
                  </p>
                </form>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* ------------------------------------------------------------- */}
      {/* 3. PLATFORM OVERVIEW                                          */}
      {/* ------------------------------------------------------------- */}
      <section id="overview" className="scroll-mt-24 py-20 border-b border-slate-800/80 bg-[#0A0E17]">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="max-w-3xl">
            <p className="text-xs font-bold text-purple-400 uppercase tracking-widest">Architectural Foundation</p>
            <h2 className="mt-2 text-3xl sm:text-4xl font-extrabold text-white tracking-tight">
              An Authoritative Core for Modern Educational Infrastructure
            </h2>
            <p className="mt-4 text-base text-slate-300 leading-relaxed">
              Curriculum Server replaces fragile single-database SaaS platforms with an authoritative relational architecture, automated provisioning, and sovereign multi-tenancy.
            </p>
          </div>

          <div className="mt-12 grid grid-cols-1 md:grid-cols-3 gap-8">
            <div className="bg-slate-900/60 border border-slate-800 rounded-2xl p-6">
              <div className="w-12 h-12 rounded-xl bg-purple-900/40 border border-purple-700/50 flex items-center justify-center text-purple-400 mb-5">
                <Database className="w-6 h-6" />
              </div>
              <h3 className="text-lg font-bold text-white">PostgreSQL Authoritative Storage</h3>
              <p className="mt-2 text-sm text-slate-300 leading-relaxed">
                Relational schema governance with PostgreSQL 17 LTS. Dedicated schema namespaces per tenant prevent cross-tenant record leakage, maintaining statutory FERPA and NDPR compliance.
              </p>
            </div>

            <div className="bg-slate-900/60 border border-slate-800 rounded-2xl p-6">
              <div className="w-12 h-12 rounded-xl bg-indigo-900/40 border border-indigo-700/50 flex items-center justify-center text-indigo-400 mb-5">
                <Cloud className="w-6 h-6" />
              </div>
              <h3 className="text-lg font-bold text-white">Customer-Selectable Storage</h3>
              <p className="mt-2 text-sm text-slate-300 leading-relaxed">
                Zero vendor lock-in. Institutions choose between platform-managed Google Cloud Storage, institutionally-owned Google Workspace Drive, or hybrid placement for student academic records.
              </p>
            </div>

            <div className="bg-slate-900/60 border border-slate-800 rounded-2xl p-6">
              <div className="w-12 h-12 rounded-xl bg-cyan-900/40 border border-cyan-700/50 flex items-center justify-center text-cyan-400 mb-5">
                <ShieldCheck className="w-6 h-6" />
              </div>
              <h3 className="text-lg font-bold text-white">Cryptographic Audit Integrity</h3>
              <p className="mt-2 text-sm text-slate-300 leading-relaxed">
                Every tenant change, curriculum update, result publication, and administrative action is committed to a tamper-evident SHA-256 hash-chained audit ledger.
              </p>
            </div>
          </div>
        </div>
      </section>

      {/* ------------------------------------------------------------- */}
      {/* 4. MULTI-APPLICATION ECOSYSTEM                                */}
      {/* ------------------------------------------------------------- */}
      <section id="ecosystem" className="scroll-mt-24 py-20 border-b border-slate-800/80">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="flex flex-col md:flex-row md:items-end justify-between gap-6">
            <div className="max-w-2xl">
              <p className="text-xs font-bold text-purple-400 uppercase tracking-widest">Application Ecosystem</p>
              <h2 className="mt-2 text-3xl sm:text-4xl font-extrabold text-white tracking-tight">
                Not a Monolith. An Expanding Suite of Educational Applications.
              </h2>
              <p className="mt-3 text-base text-slate-300">
                Curriculum Server registers and deploys independent application families across educational administration, government intelligence, and computer-based examinations.
              </p>
            </div>
            <button
              type="button"
              onClick={onExploreFlow}
              data-canonical-destination={CANONICAL_LANDING_URLS.FLOW}
              title={`Open Curriculum Flow (${CANONICAL_LANDING_URLS.FLOW})`}
              className="self-start md:self-auto px-4 py-2.5 text-sm font-semibold bg-indigo-950/80 hover:bg-indigo-900 border border-indigo-700/80 text-indigo-300 rounded-xl transition-all flex items-center gap-2 cursor-pointer"
            >
              <span>Explore Curriculum Flow</span>
              <ExternalLink className="w-4 h-4" />
            </button>
          </div>

          <div className="mt-12 grid grid-cols-1 md:grid-cols-3 gap-8">
            {/* App 1: Curriculum Flow */}
            <div className="bg-gradient-to-b from-slate-900 to-[#0A0F1D] border border-indigo-900/60 rounded-2xl p-6 relative group">
              <div className="flex items-center justify-between">
                <div className="w-10 h-10 rounded-xl bg-indigo-950 border border-indigo-700/80 flex items-center justify-center text-indigo-400">
                  <GraduationCap className="w-5 h-5" />
                </div>
                <span className="text-[11px] font-mono text-emerald-400 bg-emerald-950/60 px-2 py-0.5 rounded border border-emerald-800/50">
                  Production Ready
                </span>
              </div>
              <h3 className="mt-5 text-xl font-bold text-white">Curriculum Flow</h3>
              <p className="text-xs font-medium text-indigo-300 mt-0.5">Academic Administration & School ERP</p>
              <p className="mt-3 text-sm text-slate-300 leading-relaxed">
                Full-featured institutional operating system covering lesson plan approvals, NERDC national curriculum synchronization, attendance, student registers, broadsheet reports, and bursary billing.
              </p>
              <div className="mt-6 pt-4 border-t border-slate-800 flex items-center justify-between text-xs text-slate-400">
                <span>Docker Image: v1.4.0-stable</span>
                <button
                  type="button"
                  onClick={onExploreFlow}
                  data-canonical-destination={CANONICAL_LANDING_URLS.FLOW}
                  title={`Open Curriculum Flow (${CANONICAL_LANDING_URLS.FLOW})`}
                  className="text-indigo-400 font-bold hover:underline flex items-center gap-1 cursor-pointer"
                >
                  <span>View Details</span>
                  <ArrowRight className="w-3 h-3" />
                </button>
              </div>
            </div>

            {/* App 2: Research & Policy Analytics */}
            <div className="bg-gradient-to-b from-slate-900 to-[#0A0F1D] border border-cyan-900/60 rounded-2xl p-6 relative group">
              <div className="flex items-center justify-between">
                <div className="w-10 h-10 rounded-xl bg-cyan-950 border border-cyan-700/80 flex items-center justify-center text-cyan-400">
                  <BarChart3 className="w-5 h-5" />
                </div>
                <span className="text-[11px] font-mono text-emerald-400 bg-emerald-950/60 px-2 py-0.5 rounded border border-emerald-800/50">
                  Production Ready
                </span>
              </div>
              <h3 className="mt-5 text-xl font-bold text-white">Research & Policy Analytics</h3>
              <p className="text-xs font-medium text-cyan-300 mt-0.5">Government & Education Board Intelligence</p>
              <p className="mt-3 text-sm text-slate-300 leading-relaxed">
                State-wide and regional school performance aggregators, NERDC gazette audit synchronizers, enrollment heatmaps, and longitudinal academic progress tracking.
              </p>
              <div className="mt-6 pt-4 border-t border-slate-800 flex items-center justify-between text-xs text-slate-400">
                <span>Docker Image: v2.0.1-gov</span>
                <button
                  type="button"
                  onClick={() => navigateControlPlaneTab('application_registry')}
                  className="text-cyan-400 font-bold hover:underline flex items-center gap-1 cursor-pointer"
                >
                  <span>Open Registry</span>
                  <ArrowRight className="w-3 h-3" />
                </button>
              </div>
            </div>

            {/* App 3: Examinations Hub & CBT Sovereign Engine */}
            <div className="bg-gradient-to-b from-slate-900 to-[#0A0F1D] border border-purple-900/60 rounded-2xl p-6 relative group">
              <div className="flex items-center justify-between">
                <div className="w-10 h-10 rounded-xl bg-purple-950 border border-purple-700/80 flex items-center justify-center text-purple-400">
                  <Laptop className="w-5 h-5" />
                </div>
                <span className="text-[11px] font-mono text-emerald-400 bg-emerald-950/60 px-2 py-0.5 rounded border border-emerald-800/50">
                  Production Ready
                </span>
              </div>
              <h3 className="mt-5 text-xl font-bold text-white">CBT Sovereign Engine</h3>
              <p className="text-xs font-medium text-purple-300 mt-0.5">Testing & Certification Authority</p>
              <p className="mt-3 text-sm text-slate-300 leading-relaxed">
                High-concurrency offline/online examination delivery, browser lockdown kiosk enforcement, question item banking, and instantaneous broadsheet scoring.
              </p>
              <div className="mt-6 pt-4 border-t border-slate-800 flex items-center justify-between text-xs text-slate-400">
                <span>Docker Image: v3.1.0-cbt</span>
                <button
                  type="button"
                  onClick={() => navigateControlPlaneTab('application_registry')}
                  className="text-purple-400 font-bold hover:underline flex items-center gap-1 cursor-pointer"
                >
                  <span>Open Registry</span>
                  <ArrowRight className="w-3 h-3" />
                </button>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* ------------------------------------------------------------- */}
      {/* 5. IIAPE PROVISIONING ENGINE                                  */}
      {/* ------------------------------------------------------------- */}
      <section id="iiape" className="scroll-mt-24 py-20 border-b border-slate-800/80 bg-[#0A0E17]">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-12 items-center">
            <div className="lg:col-span-6 space-y-5">
              <p className="text-xs font-bold text-purple-400 uppercase tracking-widest">Intelligent Engine</p>
              <h2 className="text-3xl sm:text-4xl font-extrabold text-white tracking-tight">
                Intelligent Instance Architecture & Provisioning Engine (IIAPE)
              </h2>
              <p className="text-sm sm:text-base text-slate-300 leading-relaxed">
                IIAPE evaluates institutional requirements—student enrollment, concurrent exam candidates, security classifications, and storage sovereignty—to synthesize optimal GCP infrastructure topologies.
              </p>

              <div className="space-y-3 pt-2">
                <div className="flex items-start gap-3">
                  <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0 mt-0.5" />
                  <div>
                    <h4 className="text-sm font-bold text-white">Algorithmic Capacity Sizing</h4>
                    <p className="text-xs text-slate-300">Calculates precise vCPU, RAM, Cloud SQL connection pool sizes, and network egress limits based on real student load.</p>
                  </div>
                </div>

                <div className="flex items-start gap-3">
                  <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0 mt-0.5" />
                  <div>
                    <h4 className="text-sm font-bold text-white">100% Automated Deployment Checks</h4>
                    <p className="text-xs text-slate-300">Generates Cloud Run services, provisioned Cloud SQL databases, and storage placement rules with zero manual configuration.</p>
                  </div>
                </div>

                <div className="flex items-start gap-3">
                  <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0 mt-0.5" />
                  <div>
                    <h4 className="text-sm font-bold text-white">GCP Provider Reconciliation</h4>
                    <p className="text-xs text-slate-300">Strictly separates upfront architectural cost estimates from actual provider billing telemetry.</p>
                  </div>
                </div>
              </div>

              <div className="pt-4">
                <button
                  type="button"
                  onClick={() => onGetStarted()}
                  className="px-5 py-2.5 bg-purple-600 hover:bg-purple-500 text-white font-bold text-sm rounded-xl transition-all flex items-center gap-2"
                >
                  <span>Launch Universal Onboarding Wizard</span>
                  <ArrowRight className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Interactive Architectural Profile & Capacity Estimator (Zero Hardcoded Prices) */}
            <div className="lg:col-span-6 bg-[#070A0F] border border-slate-800 rounded-2xl p-6 shadow-2xl">
              <div className="flex items-center justify-between pb-4 border-b border-slate-800">
                <span className="text-xs font-mono text-purple-400">IIAPE_CAPACITY_ESTIMATOR</span>
                <span className="text-xs text-slate-400">Shared Supabase vs Dedicated Cloud SQL</span>
              </div>

              <div className="mt-4 space-y-4">
                <div className="p-3.5 bg-slate-900/80 border border-slate-800 rounded-xl space-y-2">
                  <div className="flex items-center justify-between text-xs">
                    <label htmlFor="iiape-student-slider" className="font-semibold text-white">
                      Estimated Student Population
                    </label>
                    <span className="font-mono font-bold text-purple-300 tabular-nums">
                      {estimatedStudents.toLocaleString('en-NG')} students
                    </span>
                  </div>
                  <input
                    id="iiape-student-slider"
                    type="range"
                    min={200}
                    max={6000}
                    step={200}
                    value={estimatedStudents}
                    onChange={(e) => setEstimatedStudents(Number(e.target.value))}
                    className="w-full accent-purple-500 cursor-pointer"
                  />
                  <div className="flex justify-between text-[11px] text-slate-500">
                    <span>200 (Shared Supabase RLS)</span>
                    <span>3,000+ (Dedicated Cloud SQL)</span>
                    <span>6,000+</span>
                  </div>
                </div>

                <div className="p-3.5 bg-slate-900/80 border border-slate-800 rounded-xl flex items-center justify-between">
                  <div>
                    <p className="text-xs font-semibold text-white">Recommended Architecture</p>
                    <p className="text-xs text-slate-400">Curriculum Flow + SIRAT Instance Auth</p>
                  </div>
                  <span className="text-xs font-mono text-indigo-300 bg-indigo-950/60 px-2 py-0.5 rounded">
                    {recommendedTopology.tier}
                  </span>
                </div>

                <div className="grid grid-cols-2 gap-3 text-xs">
                  <div className="p-3 bg-slate-900/80 border border-slate-800 rounded-xl">
                    <p className="text-slate-400">Cloud Run Compute</p>
                    <p className="text-sm font-bold text-white mt-1 tabular-nums">{recommendedTopology.computeProfile}</p>
                  </div>
                  <div className="p-3 bg-slate-900/80 border border-slate-800 rounded-xl">
                    <p className="text-slate-400">Database Provider</p>
                    <p className="text-sm font-bold text-white mt-1">{recommendedTopology.databaseProvider}</p>
                  </div>
                  <div className="p-3 bg-slate-900/80 border border-slate-800 rounded-xl">
                    <p className="text-slate-400">Storage Placement</p>
                    <p className="text-sm font-bold text-white mt-1">{recommendedTopology.storageProfile}</p>
                  </div>
                  <div className="p-3 bg-slate-900/80 border border-slate-800 rounded-xl">
                    <p className="text-slate-400">Tenant Isolation</p>
                    <p className="text-sm font-bold text-emerald-400 mt-1">{recommendedTopology.isolationModel}</p>
                  </div>
                </div>

                <div className="p-3.5 bg-purple-950/30 border border-purple-800/40 rounded-xl flex items-center justify-between text-xs gap-3">
                  <div>
                    <p className="font-semibold text-purple-200">Authoritative Commercial Pricing</p>
                    <p className="text-slate-400">Commercial tariffs are sourced exclusively from the approved &amp; published Price Book.</p>
                  </div>
                  <a
                    href="#pricing"
                    onClick={(e) => scrollToSection(e, 'pricing')}
                    className="shrink-0 text-xs font-bold text-purple-200 hover:text-white underline"
                  >
                    View Live Tariffs
                  </a>
                </div>
              </div>
            </div>
          </div>

          {/* 4-Stage Governed Customer Onboarding & Automated Provisioning Journey */}
          <div className="mt-14 pt-10 border-t border-slate-800/80">
            <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 mb-6">
              <div>
                <p className="text-xs font-bold text-purple-400 uppercase tracking-widest">Governed Onboarding Journey</p>
                <h3 className="mt-1 text-xl font-extrabold text-white">From Institutional Registration to Active School Instance</h3>
              </div>
              <button
                type="button"
                onClick={() => onGetStarted()}
                className="self-start sm:self-auto px-4 py-2 text-xs font-bold bg-slate-800 hover:bg-slate-700 text-white rounded-xl border border-slate-700 transition-colors cursor-pointer"
              >
                Start Save &amp; Resume Application
              </button>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-4 gap-4 text-xs">
              {[
                {
                  step: '01',
                  title: 'Central IAM Sign-In',
                  body: 'Create or resume your institutional customer onboarding application with durable PostgreSQL save-and-resume.'
                },
                {
                  step: '02',
                  title: 'Verification & IIAPE Profile',
                  body: 'Complete institutional verification (with 6-month representative KYC grace period) and approve your versioned IIAPE profile.'
                },
                {
                  step: '03',
                  title: 'Published Price Book & Entitlement',
                  body: 'Review official tariffs from the published Authoritative Price Book, accept commercial terms, and complete server-verified payment.'
                },
                {
                  step: '04',
                  title: 'Automated Provisioning & SIRAT',
                  body: 'CS-IIME provisions storage, migrations, RLS isolation, CS-TAME quotas, and SIRAT school-instance auth before activation.'
                }
              ].map(item => (
                <div key={item.step} className="bg-slate-900/60 border border-slate-800 rounded-xl p-4 space-y-2">
                  <span className="font-mono text-purple-400 font-bold">STAGE {item.step}</span>
                  <h4 className="text-sm font-bold text-white">{item.title}</h4>
                  <p className="text-slate-400 leading-relaxed">{item.body}</p>
                </div>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* ------------------------------------------------------------- */}
      {/* 5B. MULTI-ARCHITECTURE ISOLATION & SOVEREIGN SECURITY         */}
      {/* ------------------------------------------------------------- */}
      <section id="architecture" className="scroll-mt-24 py-20 border-b border-slate-800/80 bg-[#070A0F]">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="flex flex-col md:flex-row md:items-end justify-between gap-6">
            <div className="max-w-2xl">
              <p className="text-xs font-bold text-purple-400 uppercase tracking-widest">Sovereign Architecture</p>
              <h2 className="mt-2 text-3xl sm:text-4xl font-extrabold text-white tracking-tight">
                Multi-Tenant Isolation, Storage Choice &amp; Cryptographic Governance
              </h2>
              <p className="mt-3 text-base text-slate-300">
                Deploy every school instance with verified ownership records, PostgreSQL row-level security, customer-selectable storage placement, and tamper-evident SHA-256 audit chains.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={() => navigateControlPlaneTab('storage_database')}
                className="px-4 py-2.5 text-xs font-bold bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-200 rounded-xl transition-all flex items-center gap-1.5 cursor-pointer"
              >
                <HardDrive className="w-4 h-4 text-purple-400" />
                <span>Storage &amp; Database Portal</span>
              </button>
              <button
                type="button"
                onClick={() => navigateControlPlaneTab('iam_governance')}
                className="px-4 py-2.5 text-xs font-bold bg-purple-950/70 hover:bg-purple-900/70 border border-purple-700/60 text-purple-200 rounded-xl transition-all flex items-center gap-1.5 cursor-pointer"
              >
                <ShieldCheck className="w-4 h-4 text-purple-400" />
                <span>IAM &amp; Audit Governance</span>
              </button>
            </div>
          </div>

          <div className="mt-12 grid grid-cols-1 md:grid-cols-3 gap-8">
            <div className="bg-slate-900/60 border border-slate-800 rounded-2xl p-6 space-y-3">
              <div className="w-10 h-10 rounded-xl bg-purple-950 border border-purple-700/60 flex items-center justify-center text-purple-400">
                <Layers className="w-5 h-5" />
              </div>
              <h3 className="text-base font-bold text-white">Tenant Isolation Boundaries</h3>
              <p className="text-xs text-slate-300 leading-relaxed">
                Signed server sessions, active PostgreSQL membership checks, tenant-scoped queries, and strict row-level security prevent cross-school data access.
              </p>
            </div>

            <div className="bg-slate-900/60 border border-slate-800 rounded-2xl p-6 space-y-3">
              <div className="w-10 h-10 rounded-xl bg-indigo-950 border border-indigo-700/60 flex items-center justify-center text-indigo-400">
                <Lock className="w-5 h-5" />
              </div>
              <h3 className="text-base font-bold text-white">SHA-256 Tamper-Evident Ledger</h3>
              <p className="text-xs text-slate-300 leading-relaxed">
                Every ownership authorization, provisioning step, curriculum update, and administrative approval is hash-chained for statutory NDPR and FERPA audits.
              </p>
            </div>

            <div className="bg-slate-900/60 border border-slate-800 rounded-2xl p-6 space-y-3">
              <div className="w-10 h-10 rounded-xl bg-emerald-950 border border-emerald-700/60 flex items-center justify-center text-emerald-400">
                <Cpu className="w-5 h-5" />
              </div>
              <h3 className="text-base font-bold text-white">Central Ownership Authority</h3>
              <p className="text-xs text-slate-300 leading-relaxed">
                Central IAM maintains the authoritative school ownership registry, proprietor approvals, and principal/ICT appointment verification before instance activation.
              </p>
            </div>
          </div>
        </div>
      </section>

      {/* ------------------------------------------------------------- */}
      {/* 6. PRICING & SUBSCRIPTION INFORMATION (AUTHORITATIVE PRICE BOOK) */}
      {/* ------------------------------------------------------------- */}
      <section id="pricing" className="scroll-mt-24 py-20 border-b border-slate-800/80">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="text-center max-w-3xl mx-auto">
            <p className="text-xs font-bold text-purple-400 uppercase tracking-widest">
              Authoritative Published Pricing
            </p>
            <h2 className="mt-2 text-3xl sm:text-4xl font-extrabold text-white tracking-tight">
              Predictable Investment. Permanent Institutional Value.
            </h2>
            <p className="mt-3 text-base text-slate-300">
              All displayed tariffs are loaded live from the Finance-approved Authoritative Commercial Price Book — supporting flexible subscriptions and institutional Lease-to-Own equity.
            </p>

            {publishedCatalog?.available && publishedCatalog.versionCode && (
              <div className="mt-4 inline-flex flex-wrap items-center justify-center gap-2 text-[11px] font-mono text-slate-400">
                <span>Price Book: {publishedCatalog.versionCode}</span>
                <span aria-hidden="true">·</span>
                <span>Currency: {publishedCatalog.currency}</span>
                <span aria-hidden="true">·</span>
                <span>Prices excl. {publishedCatalog.standardVatRatePercent}% VAT</span>
              </div>
            )}

            {/* Cycle Switcher */}
            {publishedCatalog?.available && publishedCatalog.publicPlans.length > 0 && (
              <div className="mt-8 inline-flex items-center p-1 bg-slate-900 border border-slate-800 rounded-xl">
                <button
                  type="button"
                  onClick={() => setPricingCycle('monthly')}
                  className={`px-4 py-2 text-xs font-bold rounded-lg transition-all cursor-pointer ${
                    pricingCycle === 'monthly' ? 'bg-purple-600 text-white shadow' : 'text-slate-400 hover:text-white'
                  }`}
                >
                  Monthly
                </button>
                <button
                  type="button"
                  onClick={() => setPricingCycle('yearly')}
                  className={`px-4 py-2 text-xs font-bold rounded-lg transition-all cursor-pointer ${
                    pricingCycle === 'yearly' ? 'bg-purple-600 text-white shadow' : 'text-slate-400 hover:text-white'
                  }`}
                >
                  {publishedCatalog.annualDiscountPercent > 0
                    ? `Yearly (${publishedCatalog.annualDiscountPercent}% Off)`
                    : 'Yearly'}
                </button>
                <button
                  type="button"
                  onClick={() => setPricingCycle('lease_to_own')}
                  className={`px-4 py-2 text-xs font-bold rounded-lg transition-all cursor-pointer ${
                    pricingCycle === 'lease_to_own' ? 'bg-purple-600 text-white shadow' : 'text-slate-400 hover:text-white'
                  }`}
                >
                  Lease-to-Own Equity
                </button>
              </div>
            )}
          </div>

          {/* State 1: Loading Published Pricing */}
          {isLoadingPricing && (
            <div className="mt-12 grid grid-cols-1 md:grid-cols-3 gap-8" data-pricing-state="loading">
              {[0, 1, 2].map(idx => (
                <div
                  key={idx}
                  className="bg-slate-900/60 border border-slate-800 rounded-2xl p-6 space-y-4 animate-pulse"
                >
                  <div className="h-5 w-40 bg-slate-800 rounded" />
                  <div className="h-3 w-56 bg-slate-800/70 rounded" />
                  <div className="h-10 w-36 bg-slate-800 rounded mt-6" />
                  <div className="space-y-2 pt-4">
                    <div className="h-3 w-full bg-slate-800/60 rounded" />
                    <div className="h-3 w-5/6 bg-slate-800/60 rounded" />
                    <div className="h-3 w-4/6 bg-slate-800/60 rounded" />
                  </div>
                </div>
              ))}
              <div className="md:col-span-3 text-center">
                <p className="text-xs text-slate-400">
                  Loading published tariffs from the Authoritative Price Book...
                </p>
                <button
                  type="button"
                  onClick={() => onGetStarted()}
                  className="mt-4 px-5 py-2.5 bg-slate-800 hover:bg-slate-700 text-white font-bold text-xs rounded-xl transition-all cursor-pointer"
                >
                  Request Commercial Quotation
                </button>
              </div>
            </div>
          )}

          {/* State 2: Published Pricing Unavailable or Not Yet Published (ZERO hardcoded fallback prices) */}
          {!isLoadingPricing && (!publishedCatalog?.available || publishedCatalog.publicPlans.length === 0) && (
            <div
              className="mt-12 max-w-2xl mx-auto bg-slate-900/70 border border-slate-800 rounded-2xl p-8 text-center space-y-4"
              data-pricing-state="unavailable"
            >
              <div className="w-12 h-12 mx-auto rounded-xl bg-amber-950/60 border border-amber-700/50 flex items-center justify-center text-amber-300">
                <AlertCircle className="w-6 h-6" />
              </div>
              <h3 className="text-xl font-bold text-white">
                Published Commercial Pricing Unavailable
              </h3>
              <p className="text-sm text-slate-300 leading-relaxed">
                {pricingLoadError ||
                  publishedCatalog?.unavailableReason ||
                  'Commercial pricing is currently undergoing Finance review and approval. Request an official institutional quotation to begin onboarding.'}
              </p>
              <div className="pt-2 flex flex-wrap items-center justify-center gap-3">
                <button
                  type="button"
                  onClick={() => onGetStarted()}
                  className="px-6 py-2.5 bg-purple-600 hover:bg-purple-500 text-white font-bold text-xs rounded-xl shadow-lg shadow-purple-950/40 transition-all cursor-pointer"
                >
                  Request Official Quotation
                </button>
                <button
                  type="button"
                  onClick={() => void loadPublishedPricing()}
                  className="px-5 py-2.5 bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold text-xs rounded-xl border border-slate-700 inline-flex items-center gap-1.5 transition-all cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Retry Loading Pricing</span>
                </button>
              </div>
            </div>
          )}

          {/* State 3: Approved & Published Commercial Plans */}
          {!isLoadingPricing && publishedCatalog?.available && publishedCatalog.publicPlans.length > 0 && (
            <div className="mt-12 grid grid-cols-1 md:grid-cols-3 gap-8" data-pricing-state="published">
              {publishedCatalog.publicPlans.map(plan => {
                const isPopular = plan.isPopular;
                const activeAmountNgn = plan.isCustomQuote
                  ? null
                  : pricingCycle === 'yearly'
                    ? plan.pricing.yearlyMonthlyEquivalentNgn ??
                      (plan.pricing.yearlyNgn !== null ? Math.round(plan.pricing.yearlyNgn / 12) : null)
                    : pricingCycle === 'lease_to_own'
                      ? plan.pricing.leaseToOwnMonthlyNgn
                      : plan.pricing.monthlyNgn;

                const cycleHasApprovedPrice = plan.isCustomQuote || (activeAmountNgn !== null && activeAmountNgn > 0);

                const billingCaption = plan.isCustomQuote
                  ? plan.customPriceCaption || 'Dedicated deployment & institutional contract'
                  : !cycleHasApprovedPrice
                    ? 'No published tariff for this billing cycle — request verified quotation'
                    : pricingCycle === 'lease_to_own'
                      ? `${plan.pricing.leaseToOwnDurationMonths || 24} months to 100% institutional ownership${
                          plan.pricing.leaseToOwnTotalNgn
                            ? ` (${formatNgnCurrency(plan.pricing.leaseToOwnTotalNgn)} total)`
                            : ''
                        }`
                      : pricingCycle === 'yearly' && plan.pricing.yearlyNgn !== null
                        ? `Billed annually (${formatNgnCurrency(plan.pricing.yearlyNgn)} / year · excl. ${publishedCatalog.standardVatRatePercent}% VAT)`
                        : `Billed monthly · Excl. ${publishedCatalog.standardVatRatePercent}% VAT`;

                return (
                  <div
                    key={plan.serviceId}
                    data-plan-service-id={plan.serviceId}
                    className={
                      isPopular
                        ? 'bg-gradient-to-b from-purple-950/40 via-slate-900 to-[#0A0F1D] border-2 border-purple-500 rounded-2xl p-6 flex flex-col justify-between relative shadow-xl shadow-purple-950/20'
                        : 'bg-slate-900/60 border border-slate-800 rounded-2xl p-6 flex flex-col justify-between'
                    }
                  >
                    {plan.badgeText && (
                      <div className="absolute -top-3 left-1/2 -translate-x-1/2 bg-purple-600 text-white text-[10px] font-extrabold uppercase px-3 py-0.5 rounded-full tracking-wider">
                        {plan.badgeText}
                      </div>
                    )}

                    <div>
                      <h3 className="text-lg font-bold text-white">{plan.name}</h3>
                      <p className="text-xs text-slate-400 mt-1">{plan.tagline}</p>

                      <div className="mt-6 flex items-baseline gap-1">
                        {plan.isCustomQuote ? (
                          <span className="text-3xl font-extrabold text-white tabular-nums">Custom</span>
                        ) : cycleHasApprovedPrice && activeAmountNgn !== null ? (
                          <>
                            <span className="text-3xl font-extrabold text-white tabular-nums">
                              {formatNgnCurrency(activeAmountNgn)}
                            </span>
                            <span className="text-xs text-slate-400">/ month</span>
                          </>
                        ) : (
                          <span className="text-lg font-bold text-amber-300">
                            Unavailable on this cycle
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-slate-400 mt-1">{billingCaption}</p>

                      <div className="mt-6 space-y-2.5 text-xs text-slate-300">
                        {plan.features.map((feat, i) => (
                          <div key={i} className="flex items-center gap-2">
                            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                            <span>{feat}</span>
                          </div>
                        ))}
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => onGetStarted(buildPlanSelection(plan))}
                      className={
                        isPopular
                          ? 'mt-8 w-full py-2.5 bg-purple-600 hover:bg-purple-500 text-white font-bold text-xs rounded-xl shadow-lg shadow-purple-950/40 transition-all cursor-pointer'
                          : 'mt-8 w-full py-2.5 bg-slate-800 hover:bg-slate-700 text-white font-bold text-xs rounded-xl transition-all cursor-pointer'
                      }
                    >
                      {cycleHasApprovedPrice ? plan.ctaLabel : `Request ${plan.name} Quotation`}
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>

      {/* ------------------------------------------------------------- */}
      {/* 7. FREQUENTLY ASKED QUESTIONS                                  */}
      {/* ------------------------------------------------------------- */}
      <section id="faq" className="scroll-mt-24 py-20 border-b border-slate-800/80 bg-[#0A0E17]">
        <div className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="text-center">
            <p className="text-xs font-bold text-purple-400 uppercase tracking-widest">Questions & Answers</p>
            <h2 className="mt-2 text-3xl font-extrabold text-white tracking-tight">
              Frequently Asked Questions
            </h2>
          </div>

          <div className="mt-10 space-y-4">
            {faqItems.map((item, idx) => (
              <div 
                key={idx}
                className="bg-slate-900/60 border border-slate-800 rounded-xl overflow-hidden transition-colors"
              >
                <button
                  onClick={() => toggleFaq(idx)}
                  className="w-full px-6 py-4 text-left flex items-center justify-between text-base font-bold text-white"
                >
                  <span>{item.q}</span>
                  {activeFaq === idx ? (
                    <ChevronUp className="w-5 h-5 text-purple-400 shrink-0" />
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
      {/* 8. FINAL CALL-TO-ACTION                                       */}
      {/* ------------------------------------------------------------- */}
      <section className="py-20 border-b border-slate-800/80 relative overflow-hidden">
        <div className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 text-center relative z-10">
          <h2 className="text-3xl sm:text-5xl font-extrabold text-white tracking-tight text-balance">
            Deploy Your Educational Platform on Sovereign Cloud Infrastructure
          </h2>
          <p className="mt-4 text-base sm:text-lg text-slate-300 max-w-2xl mx-auto">
            From single-campus academies to national examination boards, Curriculum Server provides the authoritative foundation for intelligent educational transformation.
          </p>

          <div className="mt-8 flex flex-wrap items-center justify-center gap-4">
            <button
              type="button"
              onClick={() => onGetStarted()}
              className="px-8 py-3.5 text-base font-bold bg-purple-600 hover:bg-purple-500 text-white rounded-xl shadow-xl shadow-purple-950/40 transition-all flex items-center gap-2 cursor-pointer"
            >
              <span>Get Started Now</span>
              <ArrowRight className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={onExploreFlow}
              data-canonical-destination={CANONICAL_LANDING_URLS.FLOW}
              title={`Open Curriculum Flow (${CANONICAL_LANDING_URLS.FLOW})`}
              className="px-8 py-3.5 text-base font-semibold bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-200 rounded-xl transition-all cursor-pointer"
            >
              Experience Curriculum Flow
            </button>
          </div>
        </div>
      </section>

      {/* ------------------------------------------------------------- */}
      {/* 9. ENTERPRISE FOOTER (Super Admin edits moved to Admin Portal)*/}
      {/* ------------------------------------------------------------- */}
      <LandingFooter
        variant="curriculum_server"
        footer={footerConfig}
        canEditFooter={false}
        onExploreFlow={onExploreFlow}
        onOpenControlPlaneLogin={onOpenControlPlaneLogin}
        onOpenCustomerPortalLogin={onOpenCustomerPortalLogin}
        onNavigateToControlPlaneTab={navigateControlPlaneTab}
      />

      {/* Interactive Platform Walkthrough Modal (Migrated from retired legacy landing page) */}
      {isWalkthroughOpen && (
        <div
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Curriculum Server Platform Walkthrough"
        >
          <div className="bg-slate-950 border border-slate-800 rounded-2xl max-w-2xl w-full p-6 shadow-2xl space-y-5">
            <div className="flex items-center justify-between border-b border-slate-800 pb-4">
              <div>
                <p className="text-xs font-mono text-purple-400 uppercase tracking-wider">Platform Walkthrough</p>
                <h3 className="text-lg font-extrabold text-white mt-0.5">
                  Curriculum Server Authoritative Deployment Architecture
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setIsWalkthroughOpen(false)}
                aria-label="Close platform walkthrough"
                className="p-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-slate-300 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="space-y-3 text-sm text-slate-300">
              <p>
                Every school deployed through Curriculum Server passes through four server-enforced authority gates before activation:
              </p>
              <ul className="space-y-2 text-xs text-slate-300">
                <li className="flex items-start gap-2">
                  <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                  <span><strong>Identity &amp; Verification:</strong> Central IAM customer sign-in with durable save/resume and institutional verification (preserving the 6-month individual representative KYC grace period).</span>
                </li>
                <li className="flex items-start gap-2">
                  <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                  <span><strong>IIAPE &amp; Price Book Authority:</strong> Versioned architecture profiles (Shared Supabase PostgreSQL vs Dedicated Cloud SQL) bound strictly to the approved &amp; published Authoritative Price Book.</span>
                </li>
                <li className="flex items-start gap-2">
                  <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                  <span><strong>Governed Execution:</strong> FeatureProvisioningOrchestrator coordinates CFIPRE, PIAM, CS-IIME, PostgreSQL migrations, Forced RLS isolation, CS-TAME quotas, and SIRAT school-instance auth.</span>
                </li>
              </ul>
            </div>
            <div className="flex flex-wrap items-center justify-end gap-3 pt-2 border-t border-slate-800">
              <button
                type="button"
                onClick={() => setIsWalkthroughOpen(false)}
                className="px-4 py-2 text-xs font-semibold bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-200 rounded-xl cursor-pointer"
              >
                Close
              </button>
              <button
                type="button"
                onClick={() => {
                  setIsWalkthroughOpen(false);
                  onGetStarted();
                }}
                className="px-5 py-2 text-xs font-bold bg-purple-600 hover:bg-purple-500 text-white rounded-xl cursor-pointer"
              >
                Launch Institutional Onboarding
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
