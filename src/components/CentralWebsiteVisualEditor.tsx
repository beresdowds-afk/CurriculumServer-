import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Clock,
  Eye,
  FileText,
  Globe,
  History,
  Image as ImageIcon,
  Layers,
  Monitor,
  Palette,
  RotateCcw,
  Save,
  Send,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Tablet,
  X,
  AlertTriangle,
  Plus,
  Trash2,
  ChevronUp,
  ChevronDown
} from 'lucide-react';
import type {
  CentralWebsiteAdminPayload,
  CentralWebsiteConfiguration,
  CentralWebsiteKey,
  CentralWebsiteSection,
  WebsiteMediaAssetKind
} from '../types/homepageEngine';
import { homepageClient } from '../services/homepageClient';
import { DEFAULT_CENTRAL_HERO_IMAGES } from '../data/centralWebsiteDefaults';
import { CurriculumServerPublicHome } from './CurriculumServerPublicHome';
import { CurriculumFlowPublicHome } from './CurriculumFlowPublicHome';

interface CentralWebsiteVisualEditorProps {
  siteKey: CentralWebsiteKey;
  onClose: () => void;
  onPublished?: (published: CentralWebsiteConfiguration) => void;
}

type EditorTabId =
  | 'branding'
  | 'hero'
  | 'sections'
  | 'faq_legal'
  | 'footer'
  | 'media'
  | 'versions'
  | 'audit';

export const CentralWebsiteVisualEditor: React.FC<CentralWebsiteVisualEditorProps> = ({
  siteKey,
  onClose,
  onPublished
}) => {
  const [payload, setPayload] = useState<CentralWebsiteAdminPayload | null>(null);
  const [draft, setDraft] = useState<CentralWebsiteConfiguration | null>(null);
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState<EditorTabId>('hero');
  const [previewDevice, setPreviewDevice] = useState<'desktop' | 'tablet' | 'mobile'>('desktop');
  const [previewMode, setPreviewMode] = useState<'draft' | 'published'>('draft');
  const [publishNote, setPublishNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [rollingBackVersion, setRollingBackVersion] = useState<number | null>(null);
  const [statusMessage, setStatusMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Media registration form state
  const [mediaKind, setMediaKind] = useState<WebsiteMediaAssetKind>('hero_image');
  const [mediaFileName, setMediaFileName] = useState('');
  const [mediaMimeType, setMediaMimeType] = useState('image/webp');
  const [mediaUrl, setMediaUrl] = useState('');
  const [mediaRegistering, setMediaRegistering] = useState(false);

  const loadWebsite = async () => {
    setLoading(true);
    setStatusMessage(null);
    try {
      const data = await homepageClient.getCentralWebsiteAdmin(siteKey);
      setPayload(data);
      setDraft(JSON.parse(JSON.stringify(data.draft)));
    } catch (err) {
      setStatusMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'Unable to load central website configuration.'
      });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadWebsite();
  }, [siteKey]);

  const permissions = payload?.permissions;

  const handleSaveDraft = async () => {
    if (!draft) return;
    setSaving(true);
    setStatusMessage(null);
    try {
      const saved = await homepageClient.saveCentralWebsiteDraft(siteKey, {
        ...draft,
        expectedDraftRevision: draft.draftRevision
      });
      setDraft(saved);
      await loadWebsite();
      setStatusMessage({
        type: 'success',
        text: `Draft saved as revision r${saved.draftRevision}. Live published site remains unchanged until published.`
      });
    } catch (err) {
      setStatusMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to save draft.'
      });
    } finally {
      setSaving(false);
    }
  };

  const handlePublish = async () => {
    if (!draft) return;
    setPublishing(true);
    setStatusMessage(null);
    try {
      // Save latest edits first so draft & publish stay in sync
      const saved = await homepageClient.saveCentralWebsiteDraft(siteKey, {
        ...draft,
        expectedDraftRevision: draft.draftRevision
      });
      const published = await homepageClient.publishCentralWebsite(siteKey, {
        publishNote: publishNote.trim() || `Published ${draft.displayName} updates`,
        expectedPublishedVersion: payload?.summary.publishedVersion,
        expectedDraftRevision: saved.draftRevision
      });
      setPublishNote('');
      await loadWebsite();
      onPublished?.(published);
      setStatusMessage({
        type: 'success',
        text: `Published live to ${published.canonicalDomain} as version v${published.version}.`
      });
    } catch (err) {
      setStatusMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to publish central website.'
      });
    } finally {
      setPublishing(false);
    }
  };

  const handleSubmitForReview = async () => {
    if (!draft) return;
    setPublishing(true);
    setStatusMessage(null);
    try {
      await homepageClient.saveCentralWebsiteDraft(siteKey, {
        ...draft,
        expectedDraftRevision: draft.draftRevision
      });
      await homepageClient.submitCentralWebsiteForApproval(
        siteKey,
        publishNote.trim() || `Editorial draft submitted for ${draft.displayName}`
      );
      setPublishNote('');
      await loadWebsite();
      setStatusMessage({
        type: 'success',
        text: 'Draft submitted for authorized Control Plane publisher approval.'
      });
    } catch (err) {
      setStatusMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to submit draft for approval.'
      });
    } finally {
      setPublishing(false);
    }
  };

  const handleRollback = async (targetVersionNumber: number) => {
    setRollingBackVersion(targetVersionNumber);
    setStatusMessage(null);
    try {
      const restored = await homepageClient.rollbackCentralWebsite(
        siteKey,
        targetVersionNumber,
        `Rollback to version v${targetVersionNumber}`
      );
      await loadWebsite();
      onPublished?.(restored);
      setStatusMessage({
        type: 'success',
        text: `Rolled back to snapshot v${targetVersionNumber} and published new live version v${restored.version}.`
      });
    } catch (err) {
      setStatusMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'Rollback failed.'
      });
    } finally {
      setRollingBackVersion(null);
    }
  };

  const handleRegisterMedia = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!mediaFileName.trim() || !mediaUrl.trim()) return;
    setMediaRegistering(true);
    setStatusMessage(null);
    try {
      const safeFile = mediaFileName.trim().replace(/[^a-zA-Z0-9._-]/g, '_');
      await homepageClient.registerCentralWebsiteMedia(siteKey, {
        assetKind: mediaKind,
        fileName: safeFile,
        mimeType: mediaMimeType,
        byteSize: 245760,
        storageObjectKey: `websites/${siteKey}/platform_eastforte/${Date.now()}_${safeFile}`,
        publicUrl: mediaUrl.trim()
      });
      setMediaFileName('');
      setMediaUrl('');
      await loadWebsite();
      setStatusMessage({
        type: 'success',
        text: `Registered media asset '${safeFile}' for ${siteKey}.`
      });
    } catch (err) {
      setStatusMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'Media registration failed.'
      });
    } finally {
      setMediaRegistering(false);
    }
  };

  const updateSection = (sectionId: string, updater: (sec: CentralWebsiteSection) => CentralWebsiteSection) => {
    if (!draft) return;
    setDraft({
      ...draft,
      sections: draft.sections.map(s => (s.id === sectionId ? updater(s) : s))
    });
  };

  const moveSection = (index: number, direction: -1 | 1) => {
    if (!draft) return;
    const targetIndex = index + direction;
    if (targetIndex < 0 || targetIndex >= draft.sections.length) return;
    const copy = [...draft.sections];
    const [moved] = copy.splice(index, 1);
    copy.splice(targetIndex, 0, moved);
    setDraft({
      ...draft,
      sections: copy.map((sec, idx) => ({ ...sec, order: idx + 1 }))
    });
  };

  const previewConfig = previewMode === 'draft' ? draft : payload?.published ?? draft;
  const isServerSite = siteKey === 'curriculum_server';

  return (
    <div className="fixed inset-0 z-[70] flex flex-col bg-slate-950 text-slate-100">
      {/* Top Toolbar */}
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 bg-slate-900/95 px-5 py-3">
        <div className="flex items-center gap-3">
          <div
            className={`flex h-9 w-9 items-center justify-center rounded-xl border ${
              isServerSite
                ? 'border-purple-500/40 bg-purple-600/20 text-purple-300'
                : 'border-emerald-500/40 bg-emerald-600/20 text-emerald-300'
            }`}
          >
            <Globe className="h-5 w-5" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-bold text-white">
                {draft?.displayName || (isServerSite ? 'Curriculum Server Website' : 'Curriculum Flow Website')}
              </h2>
              <span className="rounded bg-slate-800 px-2 py-0.5 font-mono text-[11px] text-slate-300">
                {draft?.canonicalDomain || (isServerSite ? 'curriculumserver.com.ng' : 'curriculumflow.com.ng')}
              </span>
              {payload && (
                <span className="rounded bg-emerald-500/15 px-2 py-0.5 text-[11px] font-semibold text-emerald-300">
                  Live v{payload.summary.publishedVersion} &middot; Draft r{draft?.draftRevision ?? payload.summary.draftRevision}
                </span>
              )}
            </div>
            <p className="text-[11px] text-slate-400">
              Canonical Renderer: <span className="font-mono text-slate-300">{draft?.canonicalComponent}</span> &bull; Independent EastForte Website Governance
            </p>
          </div>
        </div>

        {/* Device & Draft/Live Preview Controls */}
        <div className="flex items-center gap-2">
          <div className="flex items-center rounded-lg border border-slate-700 bg-slate-950 p-0.5 text-xs">
            <button
              type="button"
              onClick={() => setPreviewMode('draft')}
              className={`rounded-md px-2.5 py-1 font-semibold transition ${
                previewMode === 'draft' ? 'bg-purple-600 text-white' : 'text-slate-400 hover:text-white'
              }`}
            >
              Draft Preview
            </button>
            <button
              type="button"
              onClick={() => setPreviewMode('published')}
              className={`rounded-md px-2.5 py-1 font-semibold transition ${
                previewMode === 'published' ? 'bg-emerald-600 text-white' : 'text-slate-400 hover:text-white'
              }`}
            >
              Live Published
            </button>
          </div>

          <div className="hidden items-center rounded-lg border border-slate-700 bg-slate-950 p-0.5 sm:flex">
            {([
              { id: 'desktop', icon: Monitor },
              { id: 'tablet', icon: Tablet },
              { id: 'mobile', icon: Smartphone }
            ] as const).map(d => {
              const Icon = d.icon;
              return (
                <button
                  key={d.id}
                  type="button"
                  onClick={() => setPreviewDevice(d.id)}
                  className={`rounded-md p-1.5 transition ${
                    previewDevice === d.id ? 'bg-slate-700 text-white' : 'text-slate-400 hover:text-white'
                  }`}
                  title={`${d.id} preview`}
                >
                  <Icon className="h-4 w-4" />
                </button>
              );
            })}
          </div>
        </div>

        {/* Action Buttons */}
        <div className="flex items-center gap-2">
          {permissions?.canSaveDraft && (
            <button
              type="button"
              disabled={saving || !draft}
              onClick={handleSaveDraft}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-slate-700 disabled:opacity-50"
            >
              <Save className="h-3.5 w-3.5" />
              {saving ? 'Saving...' : 'Save Draft'}
            </button>
          )}

          {permissions?.canPublish ? (
            <button
              type="button"
              disabled={publishing || !draft}
              onClick={handlePublish}
              className={`inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-xs font-bold text-white shadow transition disabled:opacity-50 ${
                isServerSite
                  ? 'bg-purple-600 hover:bg-purple-500'
                  : 'bg-emerald-600 hover:bg-emerald-500'
              }`}
            >
              <Send className="h-3.5 w-3.5" />
              {publishing ? 'Publishing...' : 'Publish Live'}
            </button>
          ) : permissions?.canSaveDraft ? (
            <button
              type="button"
              disabled={publishing || !draft}
              onClick={handleSubmitForReview}
              className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 px-3.5 py-2 text-xs font-bold text-white hover:bg-amber-500 disabled:opacity-50"
            >
              <Send className="h-3.5 w-3.5" />
              Submit for Publisher Review
            </button>
          ) : null}

          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-slate-700 p-2 text-slate-400 transition hover:bg-slate-800 hover:text-white"
            title="Close Website Editor"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </header>

      {/* Status Banner */}
      {statusMessage && (
        <div
          className={`flex items-center justify-between px-5 py-2.5 text-xs font-medium ${
            statusMessage.type === 'success'
              ? 'border-b border-emerald-500/30 bg-emerald-950/60 text-emerald-200'
              : 'border-b border-rose-500/30 bg-rose-950/60 text-rose-200'
          }`}
        >
          <span className="flex items-center gap-2">
            {statusMessage.type === 'success' ? (
              <CheckCircle2 className="h-4 w-4 text-emerald-400" />
            ) : (
              <AlertTriangle className="h-4 w-4 text-rose-400" />
            )}
            {statusMessage.text}
          </span>
          <button
            type="button"
            onClick={() => setStatusMessage(null)}
            className="text-slate-400 hover:text-white"
          >
            Dismiss
          </button>
        </div>
      )}

      {loading || !draft || !payload ? (
        <div className="flex flex-1 items-center justify-center text-sm text-slate-400">
          Loading durable website configuration...
        </div>
      ) : (
        <div className="flex flex-1 overflow-hidden">
          {/* Left Editor Panel */}
          <aside className="flex w-full max-w-[430px] shrink-0 flex-col border-r border-slate-800 bg-slate-900">
            {/* Sub-tabs */}
            <div className="grid grid-cols-4 gap-1 border-b border-slate-800 p-2">
              {([
                { id: 'branding', label: 'Brand', icon: Palette },
                { id: 'hero', label: 'Hero', icon: Sparkles },
                { id: 'sections', label: 'Sections', icon: Layers },
                { id: 'faq_legal', label: 'FAQ/Legal', icon: FileText },
                { id: 'footer', label: 'Footer', icon: Globe },
                { id: 'media', label: 'Media', icon: ImageIcon },
                { id: 'versions', label: 'Versions', icon: History },
                { id: 'audit', label: 'Audit', icon: ShieldCheck }
              ] as const).map(tab => {
                const Icon = tab.icon;
                const active = activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setActiveTab(tab.id)}
                    className={`flex flex-col items-center gap-1 rounded-lg px-2 py-2 text-[10px] font-semibold transition ${
                      active
                        ? 'bg-purple-600/20 text-purple-200 border border-purple-500/40'
                        : 'text-slate-400 hover:bg-slate-800 hover:text-white border border-transparent'
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5" />
                    <span>{tab.label}</span>
                  </button>
                );
              })}
            </div>

            {/* Form Body */}
            <div className="flex-1 space-y-4 overflow-y-auto p-4 text-xs">
              {activeTab === 'branding' && (
                <div className="space-y-3">
                  <h3 className="font-bold text-white">Header &amp; Brand Identity</h3>
                  <div>
                    <label className="mb-1 block text-slate-400">Header Brand Label</label>
                    <input
                      type="text"
                      value={draft.header.brandLabel}
                      onChange={e =>
                        setDraft({ ...draft, header: { ...draft.header, brandLabel: e.target.value } })
                      }
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-slate-400">Primary Header CTA</label>
                    <input
                      type="text"
                      value={draft.header.primaryCtaLabel}
                      onChange={e =>
                        setDraft({ ...draft, header: { ...draft.header, primaryCtaLabel: e.target.value } })
                      }
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-slate-400">Secondary Header CTA</label>
                    <input
                      type="text"
                      value={draft.header.secondaryCtaLabel}
                      onChange={e =>
                        setDraft({ ...draft, header: { ...draft.header, secondaryCtaLabel: e.target.value } })
                      }
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-slate-400">Tagline</label>
                    <input
                      type="text"
                      value={draft.tagline}
                      onChange={e => setDraft({ ...draft, tagline: e.target.value })}
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-slate-400">Logo Image URL (HTTPS or /assets/...)</label>
                    <input
                      type="text"
                      value={draft.logoUrl || ''}
                      onChange={e => setDraft({ ...draft, logoUrl: e.target.value })}
                      placeholder="https://..."
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
                    />
                  </div>
                  <div className="space-y-2 border-t border-slate-800 pt-3">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-slate-300">Header Navigation Links</span>
                      <button
                        type="button"
                        onClick={() =>
                          setDraft({
                            ...draft,
                            header: {
                              ...draft.header,
                              navLinks: [
                                ...(draft.header.navLinks || []),
                                { id: `nav_${Date.now()}`, label: 'Teachers Suite', href: '#teachers-suite' }
                              ]
                            }
                          })
                        }
                        className="inline-flex items-center gap-1 rounded-md bg-slate-800 px-2 py-1 text-[11px] font-semibold text-purple-300 hover:bg-slate-700"
                      >
                        <Plus className="h-3 w-3" /> Add Link
                      </button>
                    </div>
                    {(draft.header.navLinks || []).map((link, idx) => (
                      <div key={link.id || idx} className="grid grid-cols-12 gap-1.5">
                        <input
                          type="text"
                          value={link.label}
                          onChange={e => {
                            const next = [...(draft.header.navLinks || [])];
                            next[idx] = { ...next[idx], label: e.target.value };
                            setDraft({ ...draft, header: { ...draft.header, navLinks: next } });
                          }}
                          placeholder="Label"
                          className="col-span-5 rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-white"
                        />
                        <input
                          type="text"
                          value={link.href}
                          onChange={e => {
                            const next = [...(draft.header.navLinks || [])];
                            next[idx] = { ...next[idx], href: e.target.value };
                            setDraft({ ...draft, header: { ...draft.header, navLinks: next } });
                          }}
                          placeholder="#section"
                          className="col-span-5 rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-300"
                        />
                        <button
                          type="button"
                          onClick={() => {
                            const next = (draft.header.navLinks || []).filter((_, i) => i !== idx);
                            setDraft({ ...draft, header: { ...draft.header, navLinks: next } });
                          }}
                          title="Remove link"
                          className="col-span-2 flex items-center justify-center rounded border border-slate-800 text-rose-400 hover:bg-rose-950/60"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {activeTab === 'hero' && (
                <div className="space-y-3">
                  <h3 className="font-bold text-white">Hero Banner &amp; Primary Messaging</h3>
                  <div>
                    <label className="mb-1 block text-slate-400">Top Announcement Badge</label>
                    <input
                      type="text"
                      value={draft.hero.badgeText}
                      onChange={e =>
                        setDraft({ ...draft, hero: { ...draft.hero, badgeText: e.target.value } })
                      }
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-slate-400">Hero Headline</label>
                    <textarea
                      rows={3}
                      value={draft.hero.headline}
                      onChange={e =>
                        setDraft({ ...draft, hero: { ...draft.hero, headline: e.target.value } })
                      }
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-slate-400">Hero Subheadline</label>
                    <textarea
                      rows={3}
                      value={draft.hero.subheadline}
                      onChange={e =>
                        setDraft({ ...draft, hero: { ...draft.hero, subheadline: e.target.value } })
                      }
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="mb-1 block text-slate-400">Primary CTA Label</label>
                      <input
                        type="text"
                        value={draft.hero.primaryCtaLabel}
                        onChange={e =>
                          setDraft({ ...draft, hero: { ...draft.hero, primaryCtaLabel: e.target.value } })
                        }
                        className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-slate-400">Secondary CTA Label</label>
                      <input
                        type="text"
                        value={draft.hero.secondaryCtaLabel}
                        onChange={e =>
                          setDraft({ ...draft, hero: { ...draft.hero, secondaryCtaLabel: e.target.value } })
                        }
                        className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
                      />
                    </div>
                  </div>
                  <div>
                    <label className="mb-1 block text-slate-400">Supporting Note</label>
                    <input
                      type="text"
                      value={draft.hero.supportingNote || ''}
                      onChange={e =>
                        setDraft({ ...draft, hero: { ...draft.hero, supportingNote: e.target.value } })
                      }
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
                    />
                  </div>
                  <div>
                    <div className="mb-1 flex items-center justify-between">
                      <label className="text-slate-400">Hero Visual Image URL</label>
                      <button
                        type="button"
                        onClick={() =>
                          setDraft({
                            ...draft,
                            hero: {
                              ...draft.hero,
                              heroImageUrl: isServerSite
                                ? DEFAULT_CENTRAL_HERO_IMAGES.curriculum_server
                                : DEFAULT_CENTRAL_HERO_IMAGES.curriculum_flow
                            }
                          })
                        }
                        className="text-[10px] font-semibold text-purple-300 hover:text-purple-200"
                      >
                        Reset Default Artwork
                      </button>
                    </div>
                    <input
                      type="text"
                      value={draft.hero.heroImageUrl || ''}
                      onChange={e =>
                        setDraft({ ...draft, hero: { ...draft.hero, heroImageUrl: e.target.value } })
                      }
                      placeholder="/assets/landing/..."
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
                    />
                  </div>
                  <div className="space-y-2 border-t border-slate-800 pt-3">
                    <span className="block font-semibold text-slate-300">Hero Trust &amp; Metric Highlights</span>
                    {(draft.hero.trustHighlights || []).map((item, idx) => (
                      <div key={idx} className="grid grid-cols-2 gap-2">
                        <input
                          type="text"
                          value={item.label}
                          onChange={e => {
                            const next = [...(draft.hero.trustHighlights || [])];
                            next[idx] = { ...next[idx], label: e.target.value };
                            setDraft({ ...draft, hero: { ...draft.hero, trustHighlights: next } });
                          }}
                          placeholder="Headline metric"
                          className="rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-white"
                        />
                        <input
                          type="text"
                          value={item.sublabel}
                          onChange={e => {
                            const next = [...(draft.hero.trustHighlights || [])];
                            next[idx] = { ...next[idx], sublabel: e.target.value };
                            setDraft({ ...draft, hero: { ...draft.hero, trustHighlights: next } });
                          }}
                          placeholder="Sublabel"
                          className="rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-slate-300"
                        />
                      </div>
                    ))}
                  </div>
                  <div>
                    <label className="mb-1 block text-slate-400">Release / Publish Changelog Note</label>
                    <input
                      type="text"
                      value={publishNote}
                      onChange={e => setPublishNote(e.target.value)}
                      placeholder="Describe what changed in this publication..."
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
                    />
                  </div>
                </div>
              )}

              {activeTab === 'sections' && (
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <h3 className="font-bold text-white">SaaS Marketing Sections</h3>
                    <button
                      type="button"
                      onClick={() =>
                        setDraft({
                          ...draft,
                          sections: [
                            ...draft.sections,
                            {
                              id: `sec_${Date.now()}`,
                              type: 'value_propositions',
                              enabled: true,
                              order: draft.sections.length + 1,
                              eyebrow: 'Highlight',
                              title: 'New Platform Highlight',
                              subtitle: 'Add verified product messaging.',
                              items: []
                            }
                          ]
                        })
                      }
                      className="inline-flex items-center gap-1 rounded-md bg-slate-800 px-2 py-1 text-[11px] font-semibold text-purple-300 hover:bg-slate-700"
                    >
                      <Plus className="h-3 w-3" /> Add Section
                    </button>
                  </div>

                  {draft.sections.map((section, idx) => (
                    <div
                      key={section.id}
                      className="space-y-2 rounded-xl border border-slate-800 bg-slate-950/70 p-3"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <label className="flex items-center gap-2 font-semibold text-white">
                          <input
                            type="checkbox"
                            checked={section.enabled}
                            onChange={e =>
                              updateSection(section.id, s => ({ ...s, enabled: e.target.checked }))
                            }
                          />
                          <span className="uppercase tracking-wider text-[10px] text-purple-300">
                            {section.type}
                          </span>
                        </label>
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => moveSection(idx, -1)}
                            className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
                            title="Move Up"
                          >
                            <ChevronUp className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => moveSection(idx, 1)}
                            className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
                            title="Move Down"
                          >
                            <ChevronDown className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              setDraft({
                                ...draft,
                                sections: draft.sections.filter(s => s.id !== section.id)
                              })
                            }
                            className="rounded p-1 text-rose-400 hover:bg-rose-950/60"
                            title="Remove Section"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                      <input
                        type="text"
                        value={section.eyebrow || ''}
                        onChange={e =>
                          updateSection(section.id, s => ({ ...s, eyebrow: e.target.value }))
                        }
                        placeholder="Section Eyebrow (e.g. Teachers Suite)"
                        className="w-full rounded border border-slate-800 bg-slate-900 px-2.5 py-1 text-[11px] text-purple-200"
                      />
                      <input
                        type="text"
                        value={section.title}
                        onChange={e =>
                          updateSection(section.id, s => ({ ...s, title: e.target.value }))
                        }
                        placeholder="Section Title"
                        className="w-full rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-white"
                      />
                      <textarea
                        rows={2}
                        value={section.subtitle || ''}
                        onChange={e =>
                          updateSection(section.id, s => ({ ...s, subtitle: e.target.value }))
                        }
                        placeholder="Section Subtitle"
                        className="w-full rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-slate-300"
                      />

                      {/* Editable Cards / Items inside this Section (e.g. Teachers Suite, Curriculum Flow, SCME) */}
                      <details className="rounded-lg border border-slate-800/90 bg-slate-900/60 p-2">
                        <summary className="flex cursor-pointer list-none items-center justify-between text-[11px] font-semibold text-slate-300">
                          <span>Cards &amp; Items ({(section.items || []).length})</span>
                          <span className="text-[10px] text-purple-300">Expand to edit</span>
                        </summary>
                        <div className="mt-2 space-y-2">
                          {(section.items || []).map((item, itemIdx) => (
                            <div
                              key={item.id || itemIdx}
                              className="space-y-1.5 rounded-lg border border-slate-800 bg-slate-950 p-2"
                            >
                              <div className="flex items-center gap-1.5">
                                <input
                                  type="text"
                                  value={item.title}
                                  onChange={e =>
                                    updateSection(section.id, s => {
                                      const items = [...(s.items || [])];
                                      items[itemIdx] = { ...items[itemIdx], title: e.target.value };
                                      return { ...s, items };
                                    })
                                  }
                                  placeholder="Card Title"
                                  className="flex-1 rounded border border-slate-700 bg-slate-900 px-2 py-1 text-[11px] font-semibold text-white"
                                />
                                <input
                                  type="text"
                                  value={item.badge || ''}
                                  onChange={e =>
                                    updateSection(section.id, s => {
                                      const items = [...(s.items || [])];
                                      items[itemIdx] = { ...items[itemIdx], badge: e.target.value };
                                      return { ...s, items };
                                    })
                                  }
                                  placeholder="Badge"
                                  className="w-24 rounded border border-slate-700 bg-slate-900 px-2 py-1 text-[10px] text-emerald-300"
                                />
                                <button
                                  type="button"
                                  onClick={() =>
                                    updateSection(section.id, s => ({
                                      ...s,
                                      items: (s.items || []).filter((_, i) => i !== itemIdx)
                                    }))
                                  }
                                  title="Remove card"
                                  className="rounded p-1 text-rose-400 hover:bg-rose-950/60"
                                >
                                  <Trash2 className="h-3 w-3" />
                                </button>
                              </div>
                              <textarea
                                rows={2}
                                value={item.description}
                                onChange={e =>
                                  updateSection(section.id, s => {
                                    const items = [...(s.items || [])];
                                    items[itemIdx] = { ...items[itemIdx], description: e.target.value };
                                    return { ...s, items };
                                  })
                                }
                                placeholder="Card description"
                                className="w-full rounded border border-slate-700 bg-slate-900 px-2 py-1 text-[11px] text-slate-300"
                              />
                            </div>
                          ))}
                          <button
                            type="button"
                            onClick={() =>
                              updateSection(section.id, s => ({
                                ...s,
                                items: [
                                  ...(s.items || []),
                                  {
                                    id: `item_${Date.now()}`,
                                    title: 'New Platform Capability',
                                    badge: 'New',
                                    description: 'Describe this capability in clear, school-friendly language.'
                                  }
                                ]
                              }))
                            }
                            className="inline-flex w-full items-center justify-center gap-1 rounded-md border border-dashed border-slate-700 py-1.5 text-[11px] font-semibold text-purple-300 hover:border-purple-500 hover:bg-slate-800"
                          >
                            <Plus className="h-3 w-3" /> Add Card Item
                          </button>
                        </div>
                      </details>
                    </div>
                  ))}
                </div>
              )}

              {activeTab === 'faq_legal' && (
                <div className="space-y-4">
                  {/* FAQ Q&A Editor */}
                  {draft.sections
                    .filter(s => s.type === 'faq')
                    .map(faqSec => (
                      <div key={faqSec.id} className="space-y-2 rounded-xl border border-slate-800 bg-slate-950/70 p-3">
                        <div className="flex items-center justify-between">
                          <h3 className="font-bold text-white">Frequently Asked Questions</h3>
                          <button
                            type="button"
                            onClick={() =>
                              updateSection(faqSec.id, s => ({
                                ...s,
                                items: [
                                  ...(s.items || []),
                                  {
                                    id: `faq_${Date.now()}`,
                                    title: 'New Question',
                                    description: 'Provide a clear answer for schools and educators.'
                                  }
                                ]
                              }))
                            }
                            className="inline-flex items-center gap-1 rounded-md bg-slate-800 px-2 py-1 text-[11px] font-semibold text-purple-300 hover:bg-slate-700"
                          >
                            <Plus className="h-3 w-3" /> Add FAQ
                          </button>
                        </div>
                        {(faqSec.items || []).map((faqItem, faqIdx) => (
                          <div key={faqItem.id || faqIdx} className="space-y-1.5 rounded-lg border border-slate-800 bg-slate-900 p-2.5">
                            <div className="flex items-center gap-1.5">
                              <input
                                type="text"
                                value={faqItem.title}
                                onChange={e =>
                                  updateSection(faqSec.id, s => {
                                    const next = [...(s.items || [])];
                                    next[faqIdx] = { ...next[faqIdx], title: e.target.value };
                                    return { ...s, items: next };
                                  })
                                }
                                placeholder="Question"
                                className="flex-1 rounded border border-slate-700 bg-slate-950 px-2 py-1 text-white"
                              />
                              <button
                                type="button"
                                onClick={() =>
                                  updateSection(faqSec.id, s => ({
                                    ...s,
                                    items: (s.items || []).filter((_, i) => i !== faqIdx)
                                  }))
                                }
                                title="Delete FAQ"
                                className="rounded p-1 text-rose-400 hover:bg-rose-950/60"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </div>
                            <textarea
                              rows={2}
                              value={faqItem.description}
                              onChange={e =>
                                updateSection(faqSec.id, s => {
                                  const next = [...(s.items || [])];
                                  next[faqIdx] = { ...next[faqIdx], description: e.target.value };
                                  return { ...s, items: next };
                                })
                              }
                              placeholder="Answer"
                              className="w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-300"
                            />
                          </div>
                        ))}
                      </div>
                    ))}

                  <h3 className="font-bold text-white">Closing CTA &amp; Legal Links</h3>
                  {draft.sections
                    .filter(s => s.type === 'subscription_cta')
                    .map(ctaSec => (
                      <div key={ctaSec.id} className="space-y-2 rounded-xl border border-slate-800 bg-slate-950/70 p-3">
                        <label className="block text-slate-400">Closing CTA Headline</label>
                        <input
                          type="text"
                          value={ctaSec.title}
                          onChange={e =>
                            updateSection(ctaSec.id, s => ({ ...s, title: e.target.value }))
                          }
                          className="w-full rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-white"
                        />
                        <label className="block text-slate-400">Closing CTA Subtitle</label>
                        <textarea
                          rows={2}
                          value={ctaSec.subtitle || ''}
                          onChange={e =>
                            updateSection(ctaSec.id, s => ({ ...s, subtitle: e.target.value }))
                          }
                          className="w-full rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-slate-300"
                        />
                        <label className="block text-slate-400">Button Text</label>
                        <input
                          type="text"
                          value={ctaSec.ctaLabel || ''}
                          onChange={e =>
                            updateSection(ctaSec.id, s => ({ ...s, ctaLabel: e.target.value }))
                          }
                          className="w-full rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-white"
                        />
                      </div>
                    ))}
                  <div className="space-y-2">
                    <div className="font-semibold text-slate-300">Legal &amp; Governance Links</div>
                    {draft.legalLinks.map((link, idx) => (
                      <div key={`${link.label}-${idx}`} className="grid grid-cols-2 gap-2">
                        <input
                          type="text"
                          value={link.label}
                          onChange={e => {
                            const next = [...draft.legalLinks];
                            next[idx] = { ...next[idx], label: e.target.value };
                            setDraft({ ...draft, legalLinks: next });
                          }}
                          className="rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-white"
                        />
                        <input
                          type="text"
                          value={link.href}
                          onChange={e => {
                            const next = [...draft.legalLinks];
                            next[idx] = { ...next[idx], href: e.target.value };
                            setDraft({ ...draft, legalLinks: next });
                          }}
                          className="rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-slate-300"
                        />
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {activeTab === 'footer' && (
                <div className="space-y-3">
                  <h3 className="font-bold text-white">Footer &amp; Institutional Contact</h3>
                  <div>
                    <label className="mb-1 block text-slate-400">Copyright Text</label>
                    <input
                      type="text"
                      value={draft.footer.copyrightText}
                      onChange={e =>
                        setDraft({
                          ...draft,
                          footer: { ...draft.footer, copyrightText: e.target.value }
                        })
                      }
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-slate-400">Institutional Address</label>
                    <input
                      type="text"
                      value={draft.footer.institutionalAddress}
                      onChange={e =>
                        setDraft({
                          ...draft,
                          footer: { ...draft.footer, institutionalAddress: e.target.value }
                        })
                      }
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-slate-400">Contact Email</label>
                    <input
                      type="email"
                      value={draft.footer.email}
                      onChange={e =>
                        setDraft({
                          ...draft,
                          footer: { ...draft.footer, email: e.target.value }
                        })
                      }
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-slate-400">Phone Number</label>
                    <input
                      type="text"
                      value={draft.footer.phoneNumber}
                      onChange={e =>
                        setDraft({
                          ...draft,
                          footer: { ...draft.footer, phoneNumber: e.target.value }
                        })
                      }
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
                    />
                  </div>
                </div>
              )}

              {activeTab === 'media' && (
                <div className="space-y-4">
                  <h3 className="font-bold text-white">Validated Object Storage Media Registry</h3>
                  {permissions?.canManageMedia && (
                    <form onSubmit={handleRegisterMedia} className="space-y-2 rounded-xl border border-slate-800 bg-slate-950/70 p-3">
                      <select
                        value={mediaKind}
                        onChange={e => setMediaKind(e.target.value as WebsiteMediaAssetKind)}
                        className="w-full rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-white"
                      >
                        <option value="hero_image">Hero Image</option>
                        <option value="screenshot">Product Screenshot</option>
                        <option value="logo">Brand Logo</option>
                        <option value="video_poster">Demo Video Poster</option>
                      </select>
                      <input
                        type="text"
                        required
                        value={mediaFileName}
                        onChange={e => setMediaFileName(e.target.value)}
                        placeholder="File name (e.g. hero-banner.webp)"
                        className="w-full rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-white"
                      />
                      <select
                        value={mediaMimeType}
                        onChange={e => setMediaMimeType(e.target.value)}
                        className="w-full rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-white"
                      >
                        <option value="image/webp">image/webp</option>
                        <option value="image/png">image/png</option>
                        <option value="image/jpeg">image/jpeg</option>
                        <option value="video/mp4">video/mp4</option>
                      </select>
                      <input
                        type="url"
                        required
                        value={mediaUrl}
                        onChange={e => setMediaUrl(e.target.value)}
                        placeholder="https://storage.googleapis.com/..."
                        className="w-full rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-white"
                      />
                      <button
                        type="submit"
                        disabled={mediaRegistering}
                        className="w-full rounded-lg bg-purple-600 py-2 font-semibold text-white hover:bg-purple-500 disabled:opacity-50"
                      >
                        {mediaRegistering ? 'Registering...' : 'Register Media Asset'}
                      </button>
                    </form>
                  )}

                  <div className="space-y-2">
                    {payload.mediaAssets.length === 0 ? (
                      <p className="text-slate-500">No media assets registered yet.</p>
                    ) : (
                      payload.mediaAssets.map(asset => (
                        <div key={asset.assetId} className="rounded-lg border border-slate-800 bg-slate-950 p-2.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate font-semibold text-white">{asset.fileName}</span>
                            <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-300">
                              {asset.assetKind}
                            </span>
                          </div>
                          <div className="mt-1 truncate font-mono text-[10px] text-slate-400">
                            {asset.publicUrl}
                          </div>
                          {asset.mimeType.startsWith('image/') && (
                            <div className="mt-2 flex gap-2">
                              <button
                                type="button"
                                onClick={() => {
                                  setDraft({
                                    ...draft,
                                    hero: { ...draft.hero, heroImageUrl: asset.publicUrl }
                                  });
                                  setStatusMessage({
                                    type: 'success',
                                    text: `Applied "${asset.fileName}" as Hero background artwork in draft.`
                                  });
                                }}
                                className="rounded bg-purple-600/25 px-2 py-1 text-[10px] font-semibold text-purple-200 hover:bg-purple-600/40"
                              >
                                Apply to Hero
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setDraft({ ...draft, logoUrl: asset.publicUrl });
                                  setStatusMessage({
                                    type: 'success',
                                    text: `Applied "${asset.fileName}" as Brand Logo in draft.`
                                  });
                                }}
                                className="rounded bg-slate-800 px-2 py-1 text-[10px] font-semibold text-slate-200 hover:bg-slate-700"
                              >
                                Apply as Logo
                              </button>
                            </div>
                          )}
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}

              {activeTab === 'versions' && (
                <div className="space-y-2.5">
                  <h3 className="font-bold text-white">Immutable Published Snapshots</h3>
                  <p className="text-[11px] text-slate-400">
                    Rolling back restores a prior snapshot by creating a new published version—historical records are never deleted.
                  </p>
                  {payload.versions.map(v => {
                    const isCurrent = v.versionNumber === payload.summary.publishedVersion;
                    return (
                      <div
                        key={v.versionId}
                        className="rounded-xl border border-slate-800 bg-slate-950/70 p-3"
                      >
                        <div className="flex items-center justify-between">
                          <span className="font-bold text-white">
                            Version v{v.versionNumber}
                            {isCurrent && (
                              <span className="ml-2 rounded bg-emerald-500/20 px-1.5 py-0.5 text-[10px] text-emerald-300">
                                LIVE
                              </span>
                            )}
                          </span>
                          {!isCurrent && permissions?.canRollback && (
                            <button
                              type="button"
                              disabled={rollingBackVersion === v.versionNumber}
                              onClick={() => handleRollback(v.versionNumber)}
                              className="inline-flex items-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-[11px] font-semibold text-amber-300 hover:bg-amber-500/20"
                            >
                              <RotateCcw className="h-3 w-3" />
                              {rollingBackVersion === v.versionNumber ? 'Restoring...' : 'Restore'}
                            </button>
                          )}
                        </div>
                        <p className="mt-1 text-slate-300">{v.publishNote}</p>
                        <div className="mt-1.5 flex items-center gap-2 text-[10px] text-slate-500">
                          <Clock className="h-3 w-3" />
                          <span>{new Date(v.publishedAt).toLocaleString()}</span>
                          <span>&bull;</span>
                          <span>{v.publishedBy}</span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {activeTab === 'audit' && (
                <div className="space-y-2">
                  <h3 className="font-bold text-white">Website Governance Audit Log</h3>
                  {payload.auditLogs.length === 0 ? (
                    <p className="text-slate-500">No audit entries recorded yet.</p>
                  ) : (
                    payload.auditLogs.map(log => (
                      <div key={log.auditId} className="rounded-lg border border-slate-800 bg-slate-950 p-2.5">
                        <div className="flex items-center justify-between">
                          <span className="font-mono text-[10px] font-bold uppercase text-purple-300">
                            {log.operation}
                          </span>
                          <span className="text-[10px] text-slate-500">
                            {new Date(log.occurredAt).toLocaleString()}
                          </span>
                        </div>
                        <p className="mt-1 text-slate-300">{log.summary}</p>
                        <div className="mt-1 text-[10px] text-slate-500">
                          Actor: {log.actorId} ({log.actorRole}) &bull; Outcome: {log.outcome}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              )}
            </div>
          </aside>

          {/* Right Live Canonical Website Preview */}
          <main className="flex flex-1 flex-col items-center overflow-auto bg-slate-950 p-5">
            <div className="mb-3 flex w-full items-center justify-between text-xs text-slate-400">
              <span className="inline-flex items-center gap-1.5 font-medium">
                <Eye className="h-3.5 w-3.5 text-purple-400" />
                Live Canonical Renderer Preview ({previewMode === 'draft' ? 'Unpublished Draft' : 'Live Published'})
              </span>
              <span className="font-mono text-[11px] text-slate-500">
                https://{draft.canonicalDomain}/
              </span>
            </div>

            <div
              className={`w-full overflow-hidden rounded-2xl border border-slate-800 shadow-2xl transition-all ${
                previewDevice === 'desktop'
                  ? 'max-w-full'
                  : previewDevice === 'tablet'
                    ? 'max-w-[768px]'
                    : 'max-w-[390px]'
              }`}
            >
              <div className="max-h-[calc(100vh-150px)] overflow-y-auto">
                {isServerSite ? (
                  <CurriculumServerPublicHome
                    onGetStarted={() => {}}
                    onExploreFlow={() => {}}
                    onOpenControlPlaneLogin={() => {}}
                    initialFooter={previewConfig?.footer}
                    websiteConfigOverride={previewConfig || undefined}
                  />
                ) : (
                  <CurriculumFlowPublicHome
                    onEnterSchoolWorkspace={() => {}}
                    onOpenSchoolSignIn={() => {}}
                    onSwitchToServer={() => {}}
                    initialFooter={previewConfig?.footer}
                    websiteConfigOverride={previewConfig || undefined}
                  />
                )}
              </div>
            </div>
          </main>
        </div>
      )}
    </div>
  );
};
