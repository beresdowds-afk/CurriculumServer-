import React, { useMemo, useState } from 'react';
import { BookOpen, RotateCcw, Search, ShieldCheck } from 'lucide-react';

export type GlossaryCategory =
  | 'All'
  | 'Architecture'
  | 'Security & Auth'
  | 'School Modules'
  | 'Billing & Infra';

export type GlossaryScope = 'Server' | 'Flow' | 'Both';

export interface TechnicalGlossaryEntry {
  id: string;
  term: string;
  meaning: string;
  category: Exclude<GlossaryCategory, 'All'>;
  appliesTo: GlossaryScope;
}

export const GLOSSARY_CATEGORIES: GlossaryCategory[] = [
  'All',
  'Architecture',
  'Security & Auth',
  'School Modules',
  'Billing & Infra'
];

export const TECHNICAL_GLOSSARY_ENTRIES: TechnicalGlossaryEntry[] = [
  {
    id: 'f0-f15',
    term: 'F0 – F15',
    meaning:
      'Canonical School Feature Architecture covering all 16 school operational modules from core academic setup and lesson notes to fees, attendance, parent portals, and analytics.',
    category: 'School Modules',
    appliesTo: 'Flow'
  },
  {
    id: 'sirat',
    term: 'SIRAT',
    meaning:
      'School Identity, Role & Access Tool (Tenant-Local IAM) that manages logins, role permissions, MFA, and session boundaries inside each individual school workspace.',
    category: 'Security & Auth',
    appliesTo: 'Flow'
  },
  {
    id: 'iiape',
    term: 'IIAPE',
    meaning:
      'Intelligent Instance Architecture & Provisioning Engine used by Curriculum Server to size, isolate, and provision shared or dedicated cloud instances per institution.',
    category: 'Architecture',
    appliesTo: 'Server'
  },
  {
    id: 'cfipre',
    term: 'CFIPRE',
    meaning:
      'Curriculum Flow Instance Provisioning & Orchestration Engine responsible for lifecycle orchestration, feature activation, and safe deployment of school ERP workspaces.',
    category: 'Architecture',
    appliesTo: 'Both'
  },
  {
    id: 'cmag',
    term: 'CMAG',
    meaning:
      'Central Messaging & Authentication Gateway that routes SMS, WhatsApp notifications, and one-time verification codes (OTP) through configured messaging providers.',
    category: 'Architecture',
    appliesTo: 'Both'
  },
  {
    id: 'cs-iime-cs-tame',
    term: 'CS-IIME / CS-TAME',
    meaning:
      'Automated provisioning, instance infrastructure management, and tenant quota/entitlement engines that keep school capacity and storage limits enforced.',
    category: 'Billing & Infra',
    appliesTo: 'Server'
  },
  {
    id: 'postgresql-rls',
    term: 'RLS (Forced PostgreSQL Row-Level Security)',
    meaning:
      'Database-level school data isolation ensuring every query is locked to a single institution so no school can ever read or modify another school’s records.',
    category: 'Security & Auth',
    appliesTo: 'Both'
  },
  {
    id: 'sha256-hmac-ledger',
    term: 'SHA-256 HMAC / Hash-Chained Audit Ledger',
    meaning:
      'Tamper-evident activity logging that cryptographically links every grade edit, fee update, approval, and administrative action for reliable auditing.',
    category: 'Security & Auth',
    appliesTo: 'Both'
  },
  {
    id: 'zero-trust-ignored-headers',
    term: 'Zero Trust / Ignored Client Headers (x-user-role, x-tenant-id)',
    meaning:
      'Server-enforced permissions where client-supplied identity or role headers are ignored and every request is authorized strictly from verified server sessions.',
    category: 'Security & Auth',
    appliesTo: 'Both'
  },
  {
    id: 'fail-closed-psp-settlement',
    term: 'Fail-Closed PSP Settlement',
    meaning:
      'Safety control ensuring live payment gateways (Paystack, OPay, Flutterwave) remain turned off until the school’s official bank settlement account is verified.',
    category: 'Billing & Infra',
    appliesTo: 'Flow'
  },
  {
    id: 'readiness-gated',
    term: 'Readiness-Gated / Provider-Configured',
    meaning:
      'Modules or integrations—such as biometric/RFID scanners, SMS channels, or payment gateways—that stay cleanly paused until required hardware or provider API keys are active.',
    category: 'School Modules',
    appliesTo: 'Flow'
  },
  {
    id: 'persistent-pwa-sync',
    term: 'Persistent PWA Sync',
    meaning:
      'Offline-friendly syncing that lets staff save eligible work locally during campus internet outages and automatically synchronizes updates when connectivity returns.',
    category: 'School Modules',
    appliesTo: 'Flow'
  },
  {
    id: 'maker-checker-approvals',
    term: 'Maker-Checker Approvals',
    meaning:
      'Dual-step leadership sign-off requiring a second authorized leader (such as Principal or Proprietor) to review and approve sensitive fee schedules, policies, or changes.',
    category: 'School Modules',
    appliesTo: 'Flow'
  },
  {
    id: 'lease-to-own',
    term: 'Lease-to-Own (LTO)',
    meaning:
      'Installment-based equity ownership path allowing schools or districts to spread payments over a fixed schedule and eventually own their dedicated system outright.',
    category: 'Billing & Infra',
    appliesTo: 'Server'
  },
  {
    id: 'nerdc-2026',
    term: 'NERDC 2026 Standards',
    meaning:
      'Nigerian Educational Research and Development Council curriculum framework governing national subject syllabi, scheme structures, and lesson-note alignment.',
    category: 'School Modules',
    appliesTo: 'Both'
  },
  {
    id: 'ndpr-ferpa',
    term: 'NDPR / FERPA',
    meaning:
      'Data privacy compliance standards (Nigeria Data Protection Regulation and Family Educational Rights and Privacy Act) guiding protection of student and institutional records.',
    category: 'Security & Auth',
    appliesTo: 'Both'
  }
];

const SCOPE_STYLES: Record<GlossaryScope, string> = {
  Server: 'border-[#9333ea]/40 bg-[#9333ea]/15 text-purple-200',
  Flow: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300',
  Both: 'border-sky-500/40 bg-sky-500/15 text-sky-200'
};

export interface TechnicalTermsGlossaryPageProps {
  onBackToDashboard?: () => void;
}

export const TechnicalTermsGlossaryPage: React.FC<TechnicalTermsGlossaryPageProps> = ({
  onBackToDashboard
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<GlossaryCategory>('All');

  const filteredEntries = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return TECHNICAL_GLOSSARY_ENTRIES.filter(entry => {
      const matchesCategory =
        selectedCategory === 'All' || entry.category === selectedCategory;
      if (!matchesCategory) return false;
      if (!query) return true;
      return (
        entry.term.toLowerCase().includes(query) ||
        entry.meaning.toLowerCase().includes(query) ||
        entry.category.toLowerCase().includes(query) ||
        entry.appliesTo.toLowerCase().includes(query)
      );
    });
  }, [searchQuery, selectedCategory]);

  const categoryCounts = useMemo(() => {
    const counts: Record<GlossaryCategory, number> = {
      All: TECHNICAL_GLOSSARY_ENTRIES.length,
      Architecture: 0,
      'Security & Auth': 0,
      'School Modules': 0,
      'Billing & Infra': 0
    };
    for (const entry of TECHNICAL_GLOSSARY_ENTRIES) {
      counts[entry.category] += 1;
    }
    return counts;
  }, []);

  const resetFilters = () => {
    setSearchQuery('');
    setSelectedCategory('All');
  };

  return (
    <div
      data-testid="technical-terms-glossary-page"
      className="min-h-full rounded-2xl bg-[#07070c] p-5 text-slate-100 sm:p-7"
    >
      {/* Page Header */}
      <div className="flex flex-col justify-between gap-4 border-b border-white/10 pb-6 md:flex-row md:items-end">
        <div>
          <div className="inline-flex items-center gap-2 text-xs font-semibold uppercase tracking-widest text-[#a855f7]">
            <ShieldCheck className="h-4 w-4" />
            <span>Super Admin Internal Reference</span>
          </div>
          <h1 className="mt-2 text-2xl font-bold tracking-tight text-white sm:text-3xl">
            Technical Terms Glossary
          </h1>
          <p className="mt-1.5 max-w-2xl text-sm text-slate-400">
            Plain-English definitions of internal platform acronyms, security mechanisms, and
            architecture terms across Curriculum Server and Curriculum Flow.
          </p>
        </div>

        <div className="flex items-center gap-3">
          <div className="rounded-xl border border-white/10 bg-[#0f101a] px-4 py-2 text-xs text-slate-300 tabular-nums">
            Showing <strong className="text-white">{filteredEntries.length}</strong> of{' '}
            <strong className="text-white">{TECHNICAL_GLOSSARY_ENTRIES.length}</strong> terms
          </div>
          {onBackToDashboard && (
            <button
              type="button"
              onClick={onBackToDashboard}
              className="rounded-xl border border-white/10 bg-[#0f101a] px-4 py-2 text-xs font-semibold text-slate-200 transition hover:border-[#9333ea]/50 hover:text-white"
            >
              Back to Overview
            </button>
          )}
        </div>
      </div>

      {/* Search Bar & Category Filter Controls */}
      <div className="mt-6 rounded-2xl border border-white/10 bg-[#0f101a] p-4 sm:p-5">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <div className="relative flex-1 max-w-xl">
            <Search
              className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400"
              aria-hidden="true"
            />
            <input
              type="search"
              aria-label="Search technical terms"
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              placeholder="Search by acronym, term, meaning, or scope (e.g. SIRAT, RLS, LTO, Flow)..."
              className="w-full rounded-xl border border-white/10 bg-[#07070c] py-2.5 pl-10 pr-4 text-sm text-white placeholder-slate-500 focus:border-[#9333ea] focus:outline-none focus:ring-2 focus:ring-[#9333ea]/25"
            />
          </div>

          <div
            role="group"
            aria-label="Glossary category filters"
            className="flex flex-wrap items-center gap-2"
          >
            {GLOSSARY_CATEGORIES.map(category => {
              const active = selectedCategory === category;
              return (
                <button
                  key={category}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setSelectedCategory(category)}
                  className={`rounded-full border px-3.5 py-1.5 text-xs font-semibold transition ${
                    active
                      ? 'border-[#a855f7] bg-[#9333ea] text-white shadow-sm shadow-[#9333ea]/30'
                      : 'border-white/10 bg-[#07070c] text-slate-300 hover:border-[#9333ea]/40 hover:text-white'
                  }`}
                >
                  {category}{' '}
                  <span className={active ? 'text-purple-100' : 'text-slate-500'}>
                    ({categoryCounts[category]})
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* 3-Column Reference Table */}
      <div className="mt-6 overflow-hidden rounded-2xl border border-white/10 bg-[#0f101a]">
        {filteredEntries.length === 0 ? (
          <div className="px-6 py-16 text-center">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl bg-[#9333ea]/15 text-[#a855f7]">
              <BookOpen className="h-6 w-6" />
            </div>
            <h2 className="mt-4 text-base font-bold text-white">No matching technical terms</h2>
            <p className="mt-1 text-sm text-slate-400">
              Try a different keyword or switch back to all categories.
            </p>
            <button
              type="button"
              onClick={resetFilters}
              className="mt-5 inline-flex items-center gap-2 rounded-xl bg-[#9333ea] px-4 py-2 text-xs font-semibold text-white transition hover:bg-[#a855f7]"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>Reset Search &amp; Filters</span>
            </button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left">
              <thead>
                <tr className="border-b border-white/10 bg-[#151726]/80 text-xs font-semibold uppercase tracking-wider text-slate-400">
                  <th scope="col" className="px-6 py-4 w-[28%]">
                    Technical Term / Acronym
                  </th>
                  <th scope="col" className="px-6 py-4 w-[54%]">
                    Plain-English Meaning
                  </th>
                  <th scope="col" className="px-6 py-4 w-[18%]">
                    Where It Applies
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/10 text-sm">
                {filteredEntries.map(entry => (
                  <tr
                    key={entry.id}
                    className="align-top transition hover:bg-white/[0.02]"
                  >
                    <td className="px-6 py-4">
                      <div className="font-bold text-white">{entry.term}</div>
                      <div className="mt-1 text-xs font-medium text-[#a855f7]">
                        {entry.category}
                      </div>
                    </td>
                    <td className="px-6 py-4 leading-relaxed text-slate-300">
                      {entry.meaning}
                    </td>
                    <td className="px-6 py-4">
                      <span
                        className={`inline-flex items-center rounded-md border px-2.5 py-1 text-xs font-semibold ${SCOPE_STYLES[entry.appliesTo]}`}
                      >
                        {entry.appliesTo}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};

export default TechnicalTermsGlossaryPage;
