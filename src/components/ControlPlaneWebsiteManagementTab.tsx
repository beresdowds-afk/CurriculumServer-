import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Clock,
  ExternalLink,
  Globe,
  Layers,
  Pencil,
  RefreshCw,
  ShieldCheck,
  AlertTriangle
} from 'lucide-react';
import type {
  CentralWebsiteKey,
  CentralWebsiteSummary
} from '../types/homepageEngine';
import { homepageClient } from '../services/homepageClient';
import { CentralWebsiteVisualEditor } from './CentralWebsiteVisualEditor';

export const ControlPlaneWebsiteManagementTab: React.FC = () => {
  const [websites, setWebsites] = useState<CentralWebsiteSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [editingSite, setEditingSite] = useState<CentralWebsiteKey | null>(null);

  const loadWebsites = async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await homepageClient.listCentralWebsites();
      setWebsites(list);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Unable to load central EastForte websites. Confirm Control Plane Website Management permissions.'
      );
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadWebsites();
  }, []);

  return (
    <div className="space-y-6">
      {/* Header Banner */}
      <div className="flex flex-wrap items-start justify-between gap-4 rounded-3xl border border-slate-800 bg-slate-900 p-6">
        <div className="space-y-1.5">
          <div className="inline-flex items-center gap-2 rounded-full border border-purple-500/30 bg-purple-500/10 px-3 py-1 text-[11px] font-bold uppercase tracking-wider text-purple-300">
            <ShieldCheck className="h-3.5 w-3.5" />
            Control Plane Administration &bull; Central Website Governance
          </div>
          <h2 className="text-xl font-extrabold text-white">Website Management</h2>
          <p className="max-w-2xl text-xs leading-relaxed text-slate-400">
            Independently author, preview, publish, and roll back the official EastForte public product
            websites for <strong className="text-slate-200">Curriculum Server</strong> and{' '}
            <strong className="text-slate-200">Curriculum Flow</strong>. School-instance websites remain
            governed independently within each school tenant.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadWebsites()}
          disabled={loading}
          className="inline-flex items-center gap-2 rounded-xl border border-slate-700 bg-slate-800 px-3.5 py-2 text-xs font-semibold text-slate-200 transition hover:bg-slate-700 hover:text-white disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          Refresh Status
        </button>
      </div>

      {error && (
        <div className="flex items-start gap-3 rounded-2xl border border-rose-500/30 bg-rose-950/50 p-4 text-xs text-rose-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
          <div>
            <div className="font-bold text-rose-100">Website Management Access or Persistence Notice</div>
            <p className="mt-1">{error}</p>
          </div>
        </div>
      )}

      {/* Managed Product Website Cards (Strictly Curriculum Server & Curriculum Flow) */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {loading && websites.length === 0 ? (
          <div className="col-span-full rounded-3xl border border-slate-800 bg-slate-900/60 p-10 text-center text-sm text-slate-400">
            Loading Curriculum Server and Curriculum Flow website records...
          </div>
        ) : (
          websites.map(site => {
            const isServer = site.siteKey === 'curriculum_server';
            const accentBorder = isServer
              ? 'border-purple-500/35 hover:border-purple-400/60'
              : 'border-emerald-500/35 hover:border-emerald-400/60';
            const accentIconBg = isServer
              ? 'bg-purple-600/20 text-purple-300 border-purple-500/40'
              : 'bg-emerald-600/20 text-emerald-300 border-emerald-500/40';
            const accentButton = isServer
              ? 'bg-purple-600 hover:bg-purple-500'
              : 'bg-emerald-600 hover:bg-emerald-500';

            return (
              <div
                key={site.websiteId}
                className={`flex flex-col justify-between rounded-3xl border bg-slate-900 p-6 transition ${accentBorder}`}
              >
                <div className="space-y-4">
                  {/* Card Top */}
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-3">
                      <div
                        className={`flex h-11 w-11 items-center justify-center rounded-2xl border ${accentIconBg}`}
                      >
                        <Globe className="h-5 w-5" />
                      </div>
                      <div>
                        <h3 className="text-base font-extrabold text-white">{site.displayName}</h3>
                        <a
                          href={`https://${site.canonicalDomain}/`}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 font-mono text-xs text-slate-300 hover:text-white"
                        >
                          {site.canonicalDomain}
                          <ExternalLink className="h-3 w-3 text-slate-500" />
                        </a>
                      </div>
                    </div>

                    <span
                      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-bold uppercase ${
                        site.publicationStatus === 'published'
                          ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                          : 'bg-amber-500/15 text-amber-300 border border-amber-500/30'
                      }`}
                    >
                      <CheckCircle2 className="h-3 w-3" />
                      {site.publicationStatus}
                    </span>
                  </div>

                  {/* Metadata Grid */}
                  <div className="grid grid-cols-2 gap-3 rounded-2xl border border-slate-800 bg-slate-950/70 p-4 text-xs">
                    <div>
                      <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                        Published Version
                      </div>
                      <div className="mt-0.5 font-mono font-bold text-white">
                        v{site.publishedVersion}{' '}
                        <span className="font-sans text-[11px] font-normal text-slate-400">
                          (Draft r{site.draftRevision})
                        </span>
                      </div>
                    </div>

                    <div>
                      <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                        Draft &amp; Approval Status
                      </div>
                      <div className="mt-0.5 font-semibold text-slate-200">
                        {site.hasUnpublishedDraft ? (
                          <span className="text-amber-300">Unpublished draft pending</span>
                        ) : (
                          <span className="text-emerald-300">Synced with live</span>
                        )}
                        {site.pendingApprovalCount > 0 && (
                          <span className="ml-1.5 rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] text-amber-200">
                            {site.pendingApprovalCount} approval
                          </span>
                        )}
                      </div>
                    </div>

                    <div>
                      <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                        Last Published
                      </div>
                      <div className="mt-0.5 flex items-center gap-1 text-slate-300">
                        <Clock className="h-3 w-3 text-slate-500" />
                        <span>{new Date(site.lastPublishedAt).toLocaleString()}</span>
                      </div>
                    </div>

                    <div>
                      <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                        Last Modified
                      </div>
                      <div className="mt-0.5 truncate text-slate-300">
                        {site.lastModifiedBy}
                      </div>
                    </div>

                    <div>
                      <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                        Domain Verification
                      </div>
                      <div className="mt-0.5 font-semibold text-emerald-300">
                        {site.domainVerified ? 'Verified Canonical Domain' : 'Pending DNS Verification'}
                      </div>
                    </div>

                    <div>
                      <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                        Canonical Component
                      </div>
                      <div className="mt-0.5 truncate font-mono text-[11px] text-slate-300">
                        {site.canonicalComponent}
                      </div>
                    </div>
                  </div>

                  {/* Aliases & Readiness */}
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
                    <span className="inline-flex items-center gap-1.5">
                      <Layers className="h-3.5 w-3.5 text-slate-500" />
                      Aliases: <span className="font-mono text-slate-300">{site.aliasDomains.slice(0, 2).join(', ')}</span>
                    </span>
                    <span
                      className={`font-semibold ${
                        site.readinessStatus === 'ready' ? 'text-emerald-400' : 'text-amber-400'
                      }`}
                    >
                      Persistence: {site.readinessStatus === 'ready' ? 'Ready' : 'Degraded'}
                    </span>
                  </div>
                </div>

                {/* Actions */}
                <div className="mt-6 flex flex-wrap items-center justify-between gap-3 border-t border-slate-800 pt-4">
                  <div className="text-[11px] text-slate-500">
                    Permissions:{' '}
                    <span className="text-slate-300">
                      {site.permissions.canPublish
                        ? 'Edit + Publish + Rollback'
                        : site.permissions.canSaveDraft
                          ? 'Draft & Preview Only'
                          : 'Read-Only View'}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setEditingSite(site.siteKey)}
                    className={`inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-xs font-bold text-white shadow transition ${accentButton}`}
                  >
                    <Pencil className="h-3.5 w-3.5" />
                    Open Visual Website Editor
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Adapted Shared Visual Editor Modal */}
      {editingSite && (
        <CentralWebsiteVisualEditor
          siteKey={editingSite}
          onClose={() => {
            setEditingSite(null);
            void loadWebsites();
          }}
          onPublished={() => {
            void loadWebsites();
          }}
        />
      )}
    </div>
  );
};
