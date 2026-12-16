import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  HomepageConfiguration,
  HomepageVersionRecord,
  HomepageSectionConfig,
  HomepageTemplateId,
  InstitutionPresetType,
  HomepagePendingApproval,
  SchoolHomepageAccessPolicy
} from '../types/homepageEngine';
import { HOMEPAGE_TEMPLATES, createDefaultPresetConfiguration } from '../data/homepageTemplatesData';
import { InstanceBrandedHomepage } from './InstanceBrandedHomepage';
import {
  Sparkles,
  Monitor,
  Tablet,
  Smartphone,
  Save,
  UploadCloud,
  Clock,
  X,
  Plus,
  Trash2,
  ArrowUp,
  ArrowDown,
  Video,
  Pencil,
  ShieldCheck,
  Lock
} from 'lucide-react';
import { homepageClient, formatFooterAddress } from '../services/homepageClient';
import { EditFooterModal } from './EditFooterModal';
import { evaluateSchoolHomepageAccess } from '../utils/homepageAccessPolicy';

export interface HomepageEditorTenantMeta {
  schoolName?: string;
  schoolSlug?: string;
  domain?: string;
  copyrightText?: string;
  institutionalAddress?: string;
  email?: string;
  phoneNumber?: string;
}

type EditorSubTab = 'templates' | 'branding' | 'hero' | 'sections' | 'auth' | 'contact' | 'versions' | 'approvals';

interface HomepageVisualEditorProps {
  instanceId: string;
  tenantMeta?: HomepageEditorTenantMeta;
  initialSubTab?: EditorSubTab;
  actorRole?: string;
  actorEmail?: string;
  assignedAdminRoles?: string[];
  isProprietorDoublingAsPrincipal?: boolean;
  onClose: () => void;
  onEnterWorkspace: () => void;
}

export const HomepageVisualEditor: React.FC<HomepageVisualEditorProps> = ({
  instanceId,
  tenantMeta,
  initialSubTab = 'templates',
  actorRole,
  actorEmail,
  assignedAdminRoles,
  isProprietorDoublingAsPrincipal = false,
  onClose,
  onEnterWorkspace
}) => {
  const [activeSubTab, setActiveSubTab] = useState<EditorSubTab>(initialSubTab);
  const [previewDevice, setPreviewDevice] = useState<'desktop' | 'tablet' | 'mobile'>('desktop');
  const [loading, setLoading] = useState<boolean>(true);
  const [savingDraft, setSavingDraft] = useState<boolean>(false);
  const [publishing, setPublishing] = useState<boolean>(false);
  const [reviewingId, setReviewingId] = useState<string | null>(null);
  const [reviewNotesMap, setReviewNotesMap] = useState<Record<string, string>>({});
  const [feedbackMsg, setFeedbackMsg] = useState<{ text: string; type: 'success' | 'error' } | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<null | { type: 'publish' } | { type: 'rollback'; versionNumber: number }>(null);
  const [isFooterModalOpen, setIsFooterModalOpen] = useState<boolean>(false);

  // Configuration & Approval State
  const [publishedConfig, setPublishedConfig] = useState<HomepageConfiguration | null>(null);
  const [draftConfig, setDraftConfig] = useState<HomepageConfiguration | null>(null);
  const [versions, setVersions] = useState<HomepageVersionRecord[]>([]);
  const [pendingApprovals, setPendingApprovals] = useState<HomepagePendingApproval[]>([]);
  const [serverPolicy, setServerPolicy] = useState<SchoolHomepageAccessPolicy | null>(null);

  const clientActorContext = useMemo(() => ({
    role: actorRole,
    email: actorEmail,
    assignedAdminRoles,
    isProprietorDoublingAsPrincipal
  }), [actorRole, actorEmail, assignedAdminRoles, isProprietorDoublingAsPrincipal]);

  const accessPolicy: SchoolHomepageAccessPolicy = serverPolicy || evaluateSchoolHomepageAccess({
    role: actorRole,
    email: actorEmail,
    assignedAdminRoles,
    isProprietorDoublingAsPrincipal
  });

  const pendingOnlyCount = pendingApprovals.filter(a => a.status === 'pending_proprietor_approval').length;

  const loadEditorData = useCallback(async () => {
    setLoading(true);
    setFeedbackMsg(null);
    try {
      const res = await homepageClient.getAdminHomepage(instanceId, clientActorContext);
      setPublishedConfig(res.published);
      setDraftConfig(res.draft || res.published);
      setVersions(res.versions || []);
      setPendingApprovals(res.pendingApprovals || []);
      if (res.accessPolicy) setServerPolicy(res.accessPolicy);
    } catch (err: unknown) {
      const errMessage = err instanceof Error ? err.message : String(err);
      const fallback = createDefaultPresetConfiguration(
        instanceId,
        instanceId,
        tenantMeta?.schoolSlug || instanceId.replace('tenant-', ''),
        tenantMeta?.schoolName || 'Institutional Campus Portal',
        'secondary_school',
        'premium_academic',
        tenantMeta?.domain
      );
      if (tenantMeta?.copyrightText) fallback.contact.copyrightText = tenantMeta.copyrightText;
      if (tenantMeta?.institutionalAddress) {
        fallback.contact.addressText = tenantMeta.institutionalAddress;
        fallback.contact.city = '';
        fallback.contact.state = '';
      }
      if (tenantMeta?.email) fallback.contact.primaryEmail = tenantMeta.email;
      if (tenantMeta?.phoneNumber) fallback.contact.primaryPhone = tenantMeta.phoneNumber;
      setPublishedConfig(fallback);
      setDraftConfig(fallback);
      const localPending = await homepageClient.getPendingApprovals(instanceId).catch(() => ({ approvals: [] }));
      setPendingApprovals(localPending.approvals || []);
      setFeedbackMsg({ text: `Loaded local editor configuration: ${errMessage}`, type: 'error' });
    } finally {
      setLoading(false);
    }
  }, [instanceId, clientActorContext, tenantMeta]);

  useEffect(() => {
    void loadEditorData();
  }, [loadEditorData]);

  const handleSaveDraft = async () => {
    if (!draftConfig) return;
    setSavingDraft(true);
    setFeedbackMsg(null);
    try {
      const updated = await homepageClient.saveDraft(instanceId, draftConfig, clientActorContext);
      setDraftConfig(updated);
      setFeedbackMsg({
        text: accessPolicy.requiresProprietorApproval
          ? 'Draft saved. Submit for School Proprietor approval before changes become public.'
          : 'Draft saved successfully.',
        type: 'success'
      });
    } catch (err: unknown) {
      setFeedbackMsg({ text: `Failed to save draft: ${(err instanceof Error ? err.message : String(err))}`, type: 'error' });
    } finally {
      setSavingDraft(false);
    }
  };

  const handlePublish = async () => {
    if (!draftConfig) return;
    setPendingConfirm(null);
    setPublishing(true);
    setFeedbackMsg(null);
    try {
      const result = await homepageClient.publishHomepage(
        instanceId,
        `Updated template '${draftConfig.templateId}' with ${draftConfig.sections.length} active sections`,
        draftConfig,
        clientActorContext
      );
      if (result.pendingApproval) {
        setFeedbackMsg({
          text:
            result.message ||
            'Submitted for School Proprietor approval — live public landing page remains unchanged until approved.',
          type: 'success'
        });
        await loadEditorData();
        setActiveSubTab('approvals');
      } else {
        setPublishedConfig(result.config);
        setDraftConfig(JSON.parse(JSON.stringify(result.config)));
        setFeedbackMsg({
          text: `Version v${result.config.versionNumber} successfully published to live domain.`,
          type: 'success'
        });
        await loadEditorData();
      }
    } catch (err: unknown) {
      setFeedbackMsg({ text: `Failed to publish: ${(err instanceof Error ? err.message : String(err))}`, type: 'error' });
    } finally {
      setPublishing(false);
    }
  };

  const handleApproveChange = async (approvalId: string) => {
    setReviewingId(approvalId);
    setFeedbackMsg(null);
    try {
      const res = await homepageClient.approvePendingChange(
        instanceId,
        approvalId,
        reviewNotesMap[approvalId] || 'Approved for public release',
        clientActorContext
      );
      setPublishedConfig(res.published);
      setDraftConfig(JSON.parse(JSON.stringify(res.published)));
      setFeedbackMsg({
        text: `Approved and published Version v${res.published.versionNumber} to live public domain.`,
        type: 'success'
      });
      await loadEditorData();
    } catch (err: unknown) {
      setFeedbackMsg({ text: `Approval failed: ${(err instanceof Error ? err.message : String(err))}`, type: 'error' });
    } finally {
      setReviewingId(null);
    }
  };

  const handleRejectChange = async (approvalId: string) => {
    setReviewingId(approvalId);
    setFeedbackMsg(null);
    try {
      await homepageClient.rejectPendingChange(
        instanceId,
        approvalId,
        reviewNotesMap[approvalId] || 'Revision requested by Proprietor',
        clientActorContext
      );
      setFeedbackMsg({
        text: 'ICT submission rejected. Live public landing page remains unchanged.',
        type: 'success'
      });
      await loadEditorData();
    } catch (err: unknown) {
      setFeedbackMsg({ text: `Rejection failed: ${(err instanceof Error ? err.message : String(err))}`, type: 'error' });
    } finally {
      setReviewingId(null);
    }
  };

  const handleRollback = async (versionNum: number) => {
    setPendingConfirm(null);
    setPublishing(true);
    setFeedbackMsg(null);
    try {
      const restored = await homepageClient.rollbackVersion(instanceId, versionNum, clientActorContext);
      setPublishedConfig(restored);
      setDraftConfig(JSON.parse(JSON.stringify(restored)));
      setFeedbackMsg({ text: `Successfully rolled back to Version v${versionNum}`, type: 'success' });
      await loadEditorData();
    } catch (err: unknown) {
      setFeedbackMsg({ text: `Rollback failed: ${(err instanceof Error ? err.message : String(err))}`, type: 'error' });
    } finally {
      setPublishing(false);
    }
  };

  const handleApplyTemplate = (tplId: HomepageTemplateId) => {
    if (!draftConfig) return;
    const tpl = HOMEPAGE_TEMPLATES.find(t => t.id === tplId);
    if (!tpl) return;

    setDraftConfig({
      ...draftConfig,
      templateId: tplId,
      branding: {
        ...draftConfig.branding,
        primaryColor: tpl.previewColorPrimary,
        secondaryColor: tpl.previewColorSecondary,
        typographyFace: tpl.typographySuggestion,
        borderRadius: tpl.defaultBorderRadius
      }
    });
  };

  const handleApplyPreset = (preset: InstitutionPresetType) => {
    if (!draftConfig) return;
    const fresh = createDefaultPresetConfiguration(
      draftConfig.instanceId,
      draftConfig.tenantId,
      draftConfig.schoolSlug,
      draftConfig.branding.institutionName,
      preset,
      draftConfig.templateId,
      draftConfig.domain
    );
    setDraftConfig({
      ...fresh,
      versionNumber: draftConfig.versionNumber
    });
    setFeedbackMsg({ text: `Preset applied: ${preset.replace(/_/g, ' ')}`, type: 'success' });
  };

  const toggleSection = (secId: string) => {
    if (!draftConfig) return;
    setDraftConfig({
      ...draftConfig,
      sections: draftConfig.sections.map(s => s.id === secId ? { ...s, enabled: !s.enabled } : s)
    });
  };

  const moveSection = (secId: string, direction: 'up' | 'down') => {
    if (!draftConfig) return;
    const secs = [...draftConfig.sections].sort((a, b) => a.order - b.order);
    const idx = secs.findIndex(s => s.id === secId);
    if (idx === -1) return;

    if (direction === 'up' && idx > 0) {
      const temp = secs[idx].order;
      secs[idx].order = secs[idx - 1].order;
      secs[idx - 1].order = temp;
    } else if (direction === 'down' && idx < secs.length - 1) {
      const temp = secs[idx].order;
      secs[idx].order = secs[idx + 1].order;
      secs[idx + 1].order = temp;
    }

    setDraftConfig({
      ...draftConfig,
      sections: secs
    });
  };

  const handleAddVideoHeroSection = () => {
    if (!draftConfig) return;
    const newSec: HomepageSectionConfig = {
      id: `sec_video_hero_${Date.now()}`,
      type: 'video_hero',
      title: 'Virtual Campus Showcase',
      subtitle: 'Experience Academic & Athletic Excellence',
      enabled: true,
      order: draftConfig.sections.length + 1,
      content: {
        description: 'Immerse yourself in our cutting-edge STEM laboratories, digital research library, and collaborative learning hubs.',
        videoUrl: 'https://www.youtube.com/watch?v=ScMzIvxBSi4',
        videoPosterUrl: 'https://images.unsplash.com/photo-1562774053-701939374585?auto=format&fit=crop&w=1600&q=80',
        videoAutoplay: false,
        videoMuted: false,
        videoLoop: false
      }
    };
    setDraftConfig({
      ...draftConfig,
      sections: [...draftConfig.sections, newSec]
    });
  };

  const handleDeleteSection = (secId: string) => {
    if (!draftConfig) return;
    const remaining = draftConfig.sections
      .filter(s => s.id !== secId)
      .map((s, idx) => ({ ...s, order: idx + 1 }));
    setDraftConfig({
      ...draftConfig,
      sections: remaining
    });
  };

  if (loading) {
    return (
      <div className="fixed inset-0 z-50 bg-[#070A0F] flex items-center justify-center text-white">
        <div className="text-center space-y-3">
          <div className="w-10 h-10 border-2 border-purple-500 border-t-transparent rounded-full animate-spin mx-auto" />
          <p className="text-sm font-semibold text-slate-300">Loading Homepage Visual Editor...</p>
        </div>
      </div>
    );
  }

  const previewWidthClass = 
    previewDevice === 'mobile' ? 'max-w-[390px] shadow-2xl border-x border-slate-700' :
    previewDevice === 'tablet' ? 'max-w-[768px] shadow-2xl border-x border-slate-700' : 'w-full';

  return (
    <div className="fixed inset-0 z-50 bg-[#0B0F17] flex flex-col text-slate-100 antialiased overflow-hidden">
      {/* ------------------------------------------------------------- */}
      {/* 1. TOP TOOLBAR                                                */}
      {/* ------------------------------------------------------------- */}
      <header className="h-16 px-6 bg-[#070A0F] border-b border-slate-800 flex items-center justify-between shrink-0">
        <div className="flex items-center gap-3">
          <div className="w-8 h-8 rounded-lg bg-purple-600 flex items-center justify-center text-white shadow-md">
            <Sparkles className="w-4 h-4" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <span className="text-sm font-bold text-white">Homepage Visual Editor</span>
              <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-purple-950/80 border border-purple-800 text-purple-300">
                Instance: {draftConfig?.schoolSlug}
              </span>
            </div>
            <p className="text-[11px] text-slate-400">
              Live Draft vs Published (Current Live: v{publishedConfig?.versionNumber || 1})
            </p>
          </div>
        </div>

        {/* Viewport Switcher */}
        <div className="hidden md:flex items-center gap-1 p-1 bg-slate-900 border border-slate-800 rounded-xl">
          <button
            onClick={() => setPreviewDevice('desktop')}
            className={`p-2 rounded-lg transition-all ${previewDevice === 'desktop' ? 'bg-purple-600 text-white shadow' : 'text-slate-400 hover:text-white'}`}
            title="Desktop View (1440px)"
          >
            <Monitor className="w-4 h-4" />
          </button>
          <button
            onClick={() => setPreviewDevice('tablet')}
            className={`p-2 rounded-lg transition-all ${previewDevice === 'tablet' ? 'bg-purple-600 text-white shadow' : 'text-slate-400 hover:text-white'}`}
            title="Tablet View (768px)"
          >
            <Tablet className="w-4 h-4" />
          </button>
          <button
            onClick={() => setPreviewDevice('mobile')}
            className={`p-2 rounded-lg transition-all ${previewDevice === 'mobile' ? 'bg-purple-600 text-white shadow' : 'text-slate-400 hover:text-white'}`}
            title="Mobile View (375px)"
          >
            <Smartphone className="w-4 h-4" />
          </button>
        </div>

        {/* Action Controls */}
        <div className="flex items-center gap-3">
          {accessPolicy.canEditInstanceLandingPage && (
            <button
              onClick={handleSaveDraft}
              disabled={savingDraft}
              className="px-3.5 py-2 text-xs font-bold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 rounded-xl transition-all flex items-center gap-1.5"
            >
              <Save className="w-3.5 h-3.5" />
              <span>{savingDraft ? 'Saving...' : 'Save Draft'}</span>
            </button>
          )}

          {accessPolicy.canEditInstanceFooter && (
            <button
              onClick={() => setIsFooterModalOpen(true)}
              className="px-3 py-2 text-xs font-semibold bg-slate-900 hover:bg-slate-800 text-slate-200 border border-slate-700 rounded-xl transition-all flex items-center gap-1.5 whitespace-nowrap shrink-0"
            >
              <Pencil className="w-3.5 h-3.5 text-amber-400" />
              <span>Edit Footer</span>
            </button>
          )}

          {accessPolicy.canEditInstanceLandingPage && (
            <button
              onClick={() => setPendingConfirm({ type: 'publish' })}
              disabled={publishing}
              className={`px-4 py-2 text-xs font-bold text-white rounded-xl shadow-lg transition-all flex items-center gap-1.5 whitespace-nowrap shrink-0 ${
                accessPolicy.requiresProprietorApproval
                  ? 'bg-amber-600 hover:bg-amber-500 shadow-amber-950/50'
                  : 'bg-purple-600 hover:bg-purple-500 shadow-purple-950/50'
              }`}
            >
              <UploadCloud className="w-3.5 h-3.5" />
              <span>
                {publishing
                  ? accessPolicy.requiresProprietorApproval
                    ? 'Submitting...'
                    : 'Publishing...'
                  : accessPolicy.requiresProprietorApproval
                    ? 'Submit for Proprietor Approval'
                    : 'Publish to Live Domain'}
              </span>
            </button>
          )}

          <button
            onClick={onClose}
            aria-label="Close Visual Editor"
            className="p-2 text-slate-400 hover:text-white rounded-lg hover:bg-slate-800 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>
      </header>

      {/* Governance Notice Banner */}
      {accessPolicy.requiresProprietorApproval && (
        <div className="px-6 py-2 bg-amber-950/60 border-b border-amber-800/60 text-amber-200 text-xs flex items-center gap-2">
          <Clock className="w-4 h-4 shrink-0 text-amber-400" />
          <span>
            ICT Staff Governance Mode: Footer edits and landing page edits must be approved by the School Proprietor (or Principal doubling as Proprietor) before going public.
          </span>
        </div>
      )}

      {!accessPolicy.canEditInstanceLandingPage && (
        <div className="px-6 py-2 bg-slate-900 border-b border-slate-800 text-slate-300 text-xs flex items-center gap-2">
          <Lock className="w-4 h-4 shrink-0 text-slate-400" />
          <span>
            {accessPolicy.denialReason ||
              'Read-only preview: Editing this school instance landing page and footer is restricted to the School Proprietor and ICT staff.'}
          </span>
        </div>
      )}

      {/* Non-blocking inline confirmation bar */}
      {pendingConfirm && (
        <div className="px-6 py-2.5 bg-amber-950/70 border-b border-amber-700/70 text-amber-100 text-xs flex flex-wrap items-center justify-between gap-3">
          <span>
            {pendingConfirm.type === 'publish'
              ? accessPolicy.requiresProprietorApproval
                ? 'Submit these landing page edits to the School Proprietor for approval? The live public page will remain unchanged until approved.'
                : 'Publish draft changes to the live instance landing page? Visitors will see updates immediately.'
              : `Roll back live landing page to Version v${pendingConfirm.versionNumber}?`}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setPendingConfirm(null)}
              className="px-3 py-1 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-300 font-semibold"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() =>
                pendingConfirm.type === 'publish'
                  ? void handlePublish()
                  : void handleRollback(pendingConfirm.versionNumber)
              }
              className="px-3 py-1 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold"
            >
              {pendingConfirm.type === 'publish'
                ? accessPolicy.requiresProprietorApproval
                  ? 'Confirm Submit'
                  : 'Confirm Publish'
                : 'Confirm Rollback'}
            </button>
          </div>
        </div>
      )}

      {/* Feedback banner */}
      {feedbackMsg && (
        <div className={`px-4 py-2 text-xs flex items-center justify-between border-b ${
          feedbackMsg.type === 'success' 
            ? 'bg-emerald-950/60 border-emerald-800/80 text-emerald-300' 
            : 'bg-rose-950/60 border-rose-800/80 text-rose-300'
        }`}>
          <span>{feedbackMsg.text}</span>
          <button onClick={() => setFeedbackMsg(null)}><X className="w-3.5 h-3.5" /></button>
        </div>
      )}

      {/* ------------------------------------------------------------- */}
      {/* 2. MAIN SPLIT INTERFACE: CONTROLS & LIVE PREVIEW             */}
      {/* ------------------------------------------------------------- */}
      <div className="flex-1 flex overflow-hidden">
        {/* Left Side: Controls Drawer */}
        <aside className="w-80 md:w-96 bg-[#090D14] border-r border-slate-800 flex flex-col shrink-0">
          {/* Subtabs */}
          <div className="p-2 border-b border-slate-800 grid grid-cols-4 gap-1 text-[11px] font-bold">
            <button
              onClick={() => setActiveSubTab('templates')}
              className={`py-1.5 px-1 rounded-lg text-center transition-all ${
                activeSubTab === 'templates' ? 'bg-purple-600 text-white shadow-sm' : 'text-slate-400 hover:text-white'
              }`}
            >
              Templates
            </button>
            <button
              onClick={() => setActiveSubTab('branding')}
              className={`py-1.5 px-1 rounded-lg text-center transition-all ${
                activeSubTab === 'branding' ? 'bg-purple-600 text-white shadow-sm' : 'text-slate-400 hover:text-white'
              }`}
            >
              Branding
            </button>
            <button
              onClick={() => setActiveSubTab('hero')}
              className={`py-1.5 px-1 rounded-lg text-center transition-all ${
                activeSubTab === 'hero' ? 'bg-purple-600 text-white shadow-sm' : 'text-slate-400 hover:text-white'
              }`}
            >
              Hero
            </button>
            <button
              onClick={() => setActiveSubTab('sections')}
              className={`py-1.5 px-1 rounded-lg text-center transition-all ${
                activeSubTab === 'sections' ? 'bg-purple-600 text-white shadow-sm' : 'text-slate-400 hover:text-white'
              }`}
            >
              Sections
            </button>
          </div>

          <div className="p-2 border-b border-slate-800 grid grid-cols-4 gap-1 text-[11px] font-bold">
            <button
              onClick={() => setActiveSubTab('auth')}
              className={`py-1.5 px-1 rounded-lg text-center transition-all ${
                activeSubTab === 'auth' ? 'bg-purple-600 text-white shadow-sm' : 'text-slate-400 hover:text-white'
              }`}
            >
              Auth
            </button>
            <button
              onClick={() => setActiveSubTab('contact')}
              className={`py-1.5 px-1 rounded-lg text-center transition-all ${
                activeSubTab === 'contact' ? 'bg-purple-600 text-white shadow-sm' : 'text-slate-400 hover:text-white'
              }`}
            >
              Footer
            </button>
            <button
              onClick={() => setActiveSubTab('approvals')}
              className={`py-1.5 px-1 rounded-lg text-center transition-all ${
                activeSubTab === 'approvals' ? 'bg-amber-600 text-white shadow-sm' : 'text-amber-300 hover:text-white'
              }`}
            >
              Approvals{pendingOnlyCount > 0 ? ` (${pendingOnlyCount})` : ''}
            </button>
            <button
              onClick={() => setActiveSubTab('versions')}
              className={`py-1.5 px-1 rounded-lg text-center transition-all ${
                activeSubTab === 'versions' ? 'bg-purple-600 text-white shadow-sm' : 'text-slate-400 hover:text-white'
              }`}
            >
              History ({versions.length})
            </button>
          </div>

          {/* Subtab Content Form */}
          <div className="flex-1 overflow-y-auto p-4 space-y-5 text-xs">
            {/* SUBTAB: TEMPLATES & PRESETS */}
            {activeSubTab === 'templates' && (
              <div className="space-y-5">
                <div>
                  <h4 className="font-bold text-white mb-2">Institution Presets</h4>
                  <p className="text-slate-400 text-[11px] mb-2.5">Quick starting layouts tailored to institution type</p>
                  <div className="grid grid-cols-2 gap-2">
                    {[
                      { key: 'secondary_school', label: 'Secondary School' },
                      { key: 'primary_school', label: 'Primary School' },
                      { key: 'university', label: 'University / Poly' },
                      { key: 'vocational', label: 'Vocational Tech' },
                      { key: 'examination_org', label: 'CBT Examination' },
                      { key: 'custom_org', label: 'Custom Org' }
                    ].map(p => (
                      <button
                        key={p.key}
                        onClick={() => handleApplyPreset(p.key as Parameters<typeof handleApplyPreset>[0])}
                        className={`p-2 rounded-xl border text-left transition-all ${
                          draftConfig?.presetType === p.key
                            ? 'bg-purple-950/60 border-purple-600 text-purple-200'
                            : 'bg-slate-900 border-slate-800 text-slate-300 hover:border-slate-700'
                        }`}
                      >
                        <span className="font-bold block">{p.label}</span>
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <h4 className="font-bold text-white mb-2">Design Template Library</h4>
                  <div className="space-y-3">
                    {HOMEPAGE_TEMPLATES.map(tpl => (
                      <div
                        key={tpl.id}
                        onClick={() => handleApplyTemplate(tpl.id)}
                        className={`p-3 rounded-xl border cursor-pointer transition-all ${
                          draftConfig?.templateId === tpl.id
                            ? 'bg-purple-950/40 border-purple-500 shadow-md'
                            : 'bg-slate-900 border-slate-800 hover:border-slate-700'
                        }`}
                      >
                        <div className="flex items-center justify-between">
                          <span className="font-bold text-white text-sm">{tpl.name}</span>
                          <div className="flex items-center gap-1.5">
                            <span 
                              className="w-3.5 h-3.5 rounded-full border border-white/20"
                              style={{ backgroundColor: tpl.previewColorPrimary }}
                            />
                            <span 
                              className="w-3.5 h-3.5 rounded-full border border-white/20"
                              style={{ backgroundColor: tpl.previewColorSecondary }}
                            />
                          </div>
                        </div>
                        <p className="text-slate-400 text-[11px] mt-1.5">{tpl.description}</p>
                        <div className="mt-2 text-[10px] text-purple-400 font-mono">
                          Font: {tpl.typographySuggestion} · Radius: {tpl.defaultBorderRadius}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {/* SUBTAB: BRANDING */}
            {activeSubTab === 'branding' && draftConfig && (
              <div className="space-y-4">
                <div>
                  <label className="block font-semibold text-slate-300 mb-1">Institution Full Name</label>
                  <input
                    type="text"
                    value={draftConfig.branding.institutionName}
                    onChange={e => setDraftConfig({
                      ...draftConfig,
                      branding: { ...draftConfig.branding, institutionName: e.target.value }
                    })}
                    className="w-full bg-[#070A0F] border border-slate-700 rounded-lg p-2 text-white"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-300 mb-1">Short Name / Code</label>
                  <input
                    type="text"
                    value={draftConfig.branding.shortName}
                    onChange={e => setDraftConfig({
                      ...draftConfig,
                      branding: { ...draftConfig.branding, shortName: e.target.value }
                    })}
                    className="w-full bg-[#070A0F] border border-slate-700 rounded-lg p-2 text-white"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-300 mb-1">Institutional Motto / Tagline</label>
                  <input
                    type="text"
                    value={draftConfig.branding.tagline}
                    onChange={e => setDraftConfig({
                      ...draftConfig,
                      branding: { ...draftConfig.branding, tagline: e.target.value }
                    })}
                    className="w-full bg-[#070A0F] border border-slate-700 rounded-lg p-2 text-white"
                  />
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block font-semibold text-slate-300 mb-1">Primary Color</label>
                    <div className="flex items-center gap-2">
                      <input
                        type="color"
                        value={draftConfig.branding.primaryColor}
                        onChange={e => setDraftConfig({
                          ...draftConfig,
                          branding: { ...draftConfig.branding, primaryColor: e.target.value }
                        })}
                        className="w-8 h-8 rounded border border-slate-700 cursor-pointer"
                      />
                      <span className="font-mono text-xs">{draftConfig.branding.primaryColor}</span>
                    </div>
                  </div>

                  <div>
                    <label className="block font-semibold text-slate-300 mb-1">Accent Gold/Tone</label>
                    <div className="flex items-center gap-2">
                      <input
                        type="color"
                        value={draftConfig.branding.accentColor}
                        onChange={e => setDraftConfig({
                          ...draftConfig,
                          branding: { ...draftConfig.branding, accentColor: e.target.value }
                        })}
                        className="w-8 h-8 rounded border border-slate-700 cursor-pointer"
                      />
                      <span className="font-mono text-xs">{draftConfig.branding.accentColor}</span>
                    </div>
                  </div>
                </div>

                <div>
                  <label className="block font-semibold text-slate-300 mb-1">Typography Family</label>
                  <select
                    value={draftConfig.branding.typographyFace}
                    onChange={e => setDraftConfig({
                      ...draftConfig,
                      branding: { ...draftConfig.branding, typographyFace: e.target.value as typeof draftConfig.branding.typographyFace }
                    })}
                    className="w-full bg-[#070A0F] border border-slate-700 rounded-lg p-2 text-white"
                  >
                    <option value="Plus Jakarta Sans">Plus Jakarta Sans (Modern Clean)</option>
                    <option value="Outfit">Outfit (Approachable Geometric)</option>
                    <option value="DM Sans">DM Sans (Corporate Authority)</option>
                    <option value="Playfair Display">Playfair Display (Academic Serif)</option>
                    <option value="Cinzel">Cinzel (Classical University)</option>
                    <option value="Manrope">Manrope (Tech & STEM)</option>
                  </select>
                </div>

                <div>
                  <label className="block font-semibold text-slate-300 mb-1">Border Radius Style</label>
                  <select
                    value={draftConfig.branding.borderRadius}
                    onChange={e => setDraftConfig({
                      ...draftConfig,
                      branding: { ...draftConfig.branding, borderRadius: e.target.value as typeof draftConfig.branding.borderRadius }
                    })}
                    className="w-full bg-[#070A0F] border border-slate-700 rounded-lg p-2 text-white"
                  >
                    <option value="none">Sharp Edges (None)</option>
                    <option value="sm">Subtle (SM)</option>
                    <option value="md">Standard (MD)</option>
                    <option value="lg">Curved (LG)</option>
                    <option value="xl">Pill Smooth (XL)</option>
                    <option value="2xl">Max Rounded (2XL)</option>
                  </select>
                </div>
              </div>
            )}

            {/* SUBTAB: HERO SECTION */}
            {activeSubTab === 'hero' && draftConfig && (
              <div className="space-y-4">
                <div>
                  <label className="block font-semibold text-slate-300 mb-1">Hero Headline</label>
                  <textarea
                    rows={2}
                    value={draftConfig.hero.headline}
                    onChange={e => setDraftConfig({
                      ...draftConfig,
                      hero: { ...draftConfig.hero, headline: e.target.value }
                    })}
                    className="w-full bg-[#070A0F] border border-slate-700 rounded-lg p-2 text-white"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-300 mb-1">Subheadline Description</label>
                  <textarea
                    rows={3}
                    value={draftConfig.hero.subheadline}
                    onChange={e => setDraftConfig({
                      ...draftConfig,
                      hero: { ...draftConfig.hero, subheadline: e.target.value }
                    })}
                    className="w-full bg-[#070A0F] border border-slate-700 rounded-lg p-2 text-white"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-300 mb-1">Kicker Badge Text</label>
                  <input
                    type="text"
                    value={draftConfig.hero.badgeText || ''}
                    onChange={e => setDraftConfig({
                      ...draftConfig,
                      hero: { ...draftConfig.hero, badgeText: e.target.value }
                    })}
                    placeholder="NERDC 2026 Aligned & Fully Accredited"
                    className="w-full bg-[#070A0F] border border-slate-700 rounded-lg p-2 text-white"
                  />
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block font-semibold text-slate-300 mb-1">Primary CTA Label</label>
                    <input
                      type="text"
                      value={draftConfig.hero.ctaPrimaryText}
                      onChange={e => setDraftConfig({
                        ...draftConfig,
                        hero: { ...draftConfig.hero, ctaPrimaryText: e.target.value }
                      })}
                      className="w-full bg-[#070A0F] border border-slate-700 rounded-lg p-2 text-white"
                    />
                  </div>

                  <div>
                    <label className="block font-semibold text-slate-300 mb-1">Secondary CTA Label</label>
                    <input
                      type="text"
                      value={draftConfig.hero.ctaSecondaryText || ''}
                      onChange={e => setDraftConfig({
                        ...draftConfig,
                        hero: { ...draftConfig.hero, ctaSecondaryText: e.target.value }
                      })}
                      className="w-full bg-[#070A0F] border border-slate-700 rounded-lg p-2 text-white"
                    />
                  </div>
                </div>

                <div className="p-3 bg-purple-950/20 border border-purple-800/40 rounded-xl space-y-3">
                  <div className="flex items-center gap-2 text-purple-300 text-xs font-bold">
                    <Video className="w-3.5 h-3.5" />
                    <span>Hero Banner Custom Video</span>
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-300 mb-1">
                      Hero Background Video URL (Optional Loop Banner)
                    </label>
                    <input
                      type="text"
                      value={draftConfig.hero.backgroundVideoUrl || ''}
                      onChange={e => setDraftConfig({
                        ...draftConfig,
                        hero: { 
                          ...draftConfig.hero, 
                          backgroundVideoUrl: e.target.value,
                          backgroundType: e.target.value.trim() ? 'video' : draftConfig.hero.backgroundType
                        }
                      })}
                      placeholder="e.g., https://... or YouTube embed / direct .mp4 link"
                      className="w-full bg-[#070A0F] border border-slate-700 rounded-lg p-2 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-purple-500"
                    />
                    <p className="text-[10px] text-slate-400 mt-1">
                      Plays ambient looping background video behind the main headline and portal access cards.
                    </p>
                  </div>
                </div>

                <div className="pt-2">
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={draftConfig.hero.showQuickAuthBox}
                      onChange={e => setDraftConfig({
                        ...draftConfig,
                        hero: { ...draftConfig.hero, showQuickAuthBox: e.target.checked }
                      })}
                      className="rounded bg-slate-900 border-slate-700 text-purple-600 focus:ring-0"
                    />
                    <span className="font-semibold text-slate-200">Show Quick Portal Login in Hero</span>
                  </label>
                </div>
              </div>
            )}

            {/* SUBTAB: SECTIONS */}
            {activeSubTab === 'sections' && draftConfig && (
              <div className="space-y-4">
                <div className="flex items-center justify-between pb-2 border-b border-slate-800">
                  <div>
                    <span className="font-bold text-white text-sm">Homepage Sections</span>
                    <p className="text-[11px] text-slate-400">Toggle, reorder, and configure custom content</p>
                  </div>
                  <button
                    type="button"
                    onClick={handleAddVideoHeroSection}
                    className="px-2.5 py-1.5 bg-purple-600 hover:bg-purple-500 text-white rounded-lg text-xs font-bold flex items-center gap-1.5 shadow transition-colors cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>+ VideoHero</span>
                  </button>
                </div>

                {draftConfig.sections.sort((a, b) => a.order - b.order).map((sec, idx) => {
                  const isVideoHero = sec.type === 'video_hero';
                  return (
                    <div 
                      key={sec.id} 
                      className={`p-3.5 bg-slate-900 border rounded-xl space-y-3 transition-colors ${
                        isVideoHero ? 'border-purple-600/50 bg-slate-900/90' : 'border-slate-800'
                      }`}
                    >
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <input
                            type="checkbox"
                            checked={sec.enabled}
                            onChange={() => toggleSection(sec.id)}
                            className="rounded bg-slate-800 border-slate-700 text-purple-600 focus:ring-0 cursor-pointer"
                          />
                          <div className="flex items-center gap-1.5">
                            {isVideoHero && <Video className="w-3.5 h-3.5 text-purple-400" />}
                            <span className="font-bold text-white text-xs">{sec.title}</span>
                          </div>
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-400 uppercase font-mono">
                            {sec.type}
                          </span>
                        </div>

                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => moveSection(sec.id, 'up')}
                            disabled={idx === 0}
                            className="p-1 text-slate-400 hover:text-white disabled:opacity-30 cursor-pointer"
                            title="Move Up"
                          >
                            <ArrowUp className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => moveSection(sec.id, 'down')}
                            disabled={idx === draftConfig.sections.length - 1}
                            className="p-1 text-slate-400 hover:text-white disabled:opacity-30 cursor-pointer"
                            title="Move Down"
                          >
                            <ArrowDown className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDeleteSection(sec.id)}
                            className="p-1 text-slate-500 hover:text-rose-400 transition-colors cursor-pointer"
                            title="Delete Section"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        <div>
                          <label className="block text-[10px] font-semibold text-slate-400 mb-1">Title</label>
                          <input
                            type="text"
                            value={sec.title}
                            onChange={e => setDraftConfig({
                              ...draftConfig,
                              sections: draftConfig.sections.map(s => s.id === sec.id ? { ...s, title: e.target.value } : s)
                            })}
                            className="w-full bg-[#070A0F] border border-slate-800 rounded p-1.5 text-xs text-slate-200 focus:outline-none focus:border-purple-500"
                          />
                        </div>
                        <div>
                          <label className="block text-[10px] font-semibold text-slate-400 mb-1">Subtitle</label>
                          <input
                            type="text"
                            value={sec.subtitle || ''}
                            onChange={e => setDraftConfig({
                              ...draftConfig,
                              sections: draftConfig.sections.map(s => s.id === sec.id ? { ...s, subtitle: e.target.value } : s)
                            })}
                            placeholder="Optional subtitle"
                            className="w-full bg-[#070A0F] border border-slate-800 rounded p-1.5 text-xs text-slate-200 focus:outline-none focus:border-purple-500"
                          />
                        </div>
                      </div>

                      {/* VideoHero Custom Video Configuration Fields */}
                      {isVideoHero && (
                        <div className="p-3 bg-purple-950/30 border border-purple-800/40 rounded-lg space-y-2.5">
                          <div className="text-[11px] font-bold text-purple-300 flex items-center gap-1.5">
                            <Video className="w-3 h-3" />
                            <span>Custom Video URL Configuration</span>
                          </div>

                          <div>
                            <label className="block text-[10px] font-semibold text-slate-300 mb-0.5">
                              Custom Video URL (YouTube, Vimeo, or MP4/WebM direct link)
                            </label>
                            <input
                              type="text"
                              value={sec.content.videoUrl || ''}
                              onChange={e => setDraftConfig({
                                ...draftConfig,
                                sections: draftConfig.sections.map(s => s.id === sec.id ? {
                                  ...s,
                                  content: { ...s.content, videoUrl: e.target.value }
                                } : s)
                              })}
                              placeholder="https://www.youtube.com/watch?v=... or direct .mp4 link"
                              className="w-full bg-[#070A0F] border border-slate-700 rounded p-1.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-purple-500"
                            />
                            <p className="text-[9px] text-slate-400 mt-0.5">
                              Accepts standard YouTube links (youtu.be or watch?v=), Vimeo links, or direct MP4/WebM stream links.
                            </p>
                          </div>

                          <div>
                            <label className="block text-[10px] font-semibold text-slate-300 mb-0.5">
                              Video Poster / Thumbnail Image URL
                            </label>
                            <input
                              type="text"
                              value={sec.content.videoPosterUrl || ''}
                              onChange={e => setDraftConfig({
                                ...draftConfig,
                                sections: draftConfig.sections.map(s => s.id === sec.id ? {
                                  ...s,
                                  content: { ...s.content, videoPosterUrl: e.target.value }
                                } : s)
                              })}
                              placeholder="https://images.unsplash.com/... or thumbnail image URL"
                              className="w-full bg-[#070A0F] border border-slate-700 rounded p-1.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-purple-500"
                            />
                          </div>

                          <div>
                            <label className="block text-[10px] font-semibold text-slate-300 mb-0.5">
                              Section Narrative / Description
                            </label>
                            <textarea
                              rows={2}
                              value={sec.content.description || ''}
                              onChange={e => setDraftConfig({
                                ...draftConfig,
                                sections: draftConfig.sections.map(s => s.id === sec.id ? {
                                  ...s,
                                  content: { ...s.content, description: e.target.value }
                                } : s)
                              })}
                              placeholder="Describe the campus tour or institutional highlight..."
                              className="w-full bg-[#070A0F] border border-slate-700 rounded p-1.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-purple-500 resize-none"
                            />
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {/* SUBTAB: AUTHENTICATION SETTINGS */}
            {activeSubTab === 'auth' && draftConfig && (
              <div className="space-y-4">
                <div>
                  <label className="block font-semibold text-slate-300 mb-1">Welcome Login Heading</label>
                  <input
                    type="text"
                    value={draftConfig.authPresentation.welcomeHeading}
                    onChange={e => setDraftConfig({
                      ...draftConfig,
                      authPresentation: { ...draftConfig.authPresentation, welcomeHeading: e.target.value }
                    })}
                    className="w-full bg-[#070A0F] border border-slate-700 rounded-lg p-2 text-white"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-300 mb-1">Welcome Subtext / Help</label>
                  <textarea
                    rows={2}
                    value={draftConfig.authPresentation.welcomeSubtext}
                    onChange={e => setDraftConfig({
                      ...draftConfig,
                      authPresentation: { ...draftConfig.authPresentation, welcomeSubtext: e.target.value }
                    })}
                    className="w-full bg-[#070A0F] border border-slate-700 rounded-lg p-2 text-white"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-300 mb-2">Permitted User Groups on Login</label>
                  <div className="space-y-1.5">
                    {(['admin', 'teacher', 'staff', 'student', 'parent'] as const).map(grp => {
                      const isChecked = draftConfig.authPresentation.enabledUserGroups.includes(grp);
                      return (
                        <label key={grp} className="flex items-center gap-2 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={isChecked}
                            onChange={() => {
                              const current = draftConfig.authPresentation.enabledUserGroups;
                              const next = isChecked ? current.filter(g => g !== grp) : [...current, grp];
                              if (next.length > 0) {
                                setDraftConfig({
                                  ...draftConfig,
                                  authPresentation: { ...draftConfig.authPresentation, enabledUserGroups: next }
                                });
                              }
                            }}
                            className="rounded bg-slate-900 border-slate-700 text-purple-600 focus:ring-0"
                          />
                          <span className="capitalize font-medium text-slate-300">{grp} Portal</span>
                        </label>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}

            {/* SUBTAB: FOOTER & CONTACT */}
            {activeSubTab === 'contact' && draftConfig && (
              <div className="space-y-3">
                <div className="flex items-center justify-between pb-2 border-b border-slate-800">
                  <span className="font-bold text-white">Footer &amp; Institutional Contact</span>
                  {accessPolicy.canEditInstanceFooter && (
                    <button
                      type="button"
                      onClick={() => setIsFooterModalOpen(true)}
                      className="px-2.5 py-1 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 border border-amber-500/40 text-[11px] font-semibold inline-flex items-center gap-1"
                    >
                      <Pencil className="w-3 h-3" />
                      <span>Edit Footer</span>
                    </button>
                  )}
                </div>

                <div>
                  <label className="block font-semibold text-slate-300 mb-1">Copyright Text</label>
                  <input
                    type="text"
                    disabled={!accessPolicy.canEditInstanceFooter}
                    value={draftConfig.contact.copyrightText || ''}
                    onChange={e => setDraftConfig({
                      ...draftConfig,
                      contact: { ...draftConfig.contact, copyrightText: e.target.value }
                    })}
                    placeholder={`© ${new Date().getFullYear()} ${draftConfig.branding.institutionName}. All rights reserved.`}
                    className="w-full bg-[#070A0F] border border-slate-700 rounded-lg p-2 text-white disabled:opacity-50 disabled:cursor-not-allowed"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-300 mb-1">Institutional Address</label>
                  <input
                    type="text"
                    disabled={!accessPolicy.canEditInstanceFooter}
                    value={draftConfig.contact.addressText}
                    onChange={e => setDraftConfig({
                      ...draftConfig,
                      contact: { ...draftConfig.contact, addressText: e.target.value }
                    })}
                    className="w-full bg-[#070A0F] border border-slate-700 rounded-lg p-2 text-white disabled:opacity-50 disabled:cursor-not-allowed"
                  />
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="block font-semibold text-slate-300 mb-1">City</label>
                    <input
                      type="text"
                      disabled={!accessPolicy.canEditInstanceFooter}
                      value={draftConfig.contact.city}
                      onChange={e => setDraftConfig({
                        ...draftConfig,
                        contact: { ...draftConfig.contact, city: e.target.value }
                      })}
                      className="w-full bg-[#070A0F] border border-slate-700 rounded-lg p-2 text-white disabled:opacity-50 disabled:cursor-not-allowed"
                    />
                  </div>
                  <div>
                    <label className="block font-semibold text-slate-300 mb-1">State</label>
                    <input
                      type="text"
                      disabled={!accessPolicy.canEditInstanceFooter}
                      value={draftConfig.contact.state}
                      onChange={e => setDraftConfig({
                        ...draftConfig,
                        contact: { ...draftConfig.contact, state: e.target.value }
                      })}
                      className="w-full bg-[#070A0F] border border-slate-700 rounded-lg p-2 text-white disabled:opacity-50 disabled:cursor-not-allowed"
                    />
                  </div>
                </div>

                <div>
                  <label className="block font-semibold text-slate-300 mb-1">Official Email</label>
                  <input
                    type="email"
                    disabled={!accessPolicy.canEditInstanceFooter}
                    value={draftConfig.contact.primaryEmail}
                    onChange={e => setDraftConfig({
                      ...draftConfig,
                      contact: { ...draftConfig.contact, primaryEmail: e.target.value }
                    })}
                    className="w-full bg-[#070A0F] border border-slate-700 rounded-lg p-2 text-white disabled:opacity-50 disabled:cursor-not-allowed"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-300 mb-1">Phone Number</label>
                  <input
                    type="text"
                    disabled={!accessPolicy.canEditInstanceFooter}
                    value={draftConfig.contact.primaryPhone}
                    onChange={e => setDraftConfig({
                      ...draftConfig,
                      contact: { ...draftConfig.contact, primaryPhone: e.target.value }
                    })}
                    className="w-full bg-[#070A0F] border border-slate-700 rounded-lg p-2 text-white disabled:opacity-50 disabled:cursor-not-allowed"
                  />
                </div>
              </div>
            )}

            {/* SUBTAB: PROPRIETOR APPROVAL QUEUE */}
            {activeSubTab === 'approvals' && (
              <div className="space-y-3">
                <div className="flex items-center justify-between pb-2 border-b border-slate-800">
                  <div className="flex items-center gap-1.5">
                    <ShieldCheck className="w-4 h-4 text-amber-400" />
                    <span className="font-bold text-white">Proprietor Approval Queue</span>
                  </div>
                  <span className="text-[11px] text-amber-300 font-mono">
                    {pendingOnlyCount} Pending
                  </span>
                </div>

                {pendingApprovals.length === 0 ? (
                  <p className="text-slate-400 text-xs">
                    No ICT footer or landing page edits pending Proprietor review.
                  </p>
                ) : (
                  pendingApprovals.map(item => (
                    <div key={item.approvalId} className="p-3 bg-slate-900 border border-slate-800 rounded-xl space-y-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-bold text-white text-xs">
                          {item.changeType === 'footer_edit' ? 'ICT Footer Edit' : 'ICT Landing Page Edit'}
                        </span>
                        <span
                          className={`text-[10px] font-bold uppercase px-2 py-0.5 rounded ${
                            item.status === 'pending_proprietor_approval'
                              ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                              : item.status === 'approved'
                                ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                                : 'bg-rose-500/20 text-rose-300 border border-rose-500/40'
                          }`}
                        >
                          {item.status === 'pending_proprietor_approval' ? 'Pending Approval' : item.status}
                        </span>
                      </div>

                      <p className="text-[11px] text-slate-300">{item.summary}</p>
                      <p className="text-[10px] text-slate-400">
                        Submitted by: <strong className="text-slate-200">{item.submittedByEmail}</strong> ({item.submittedByRole}) ·{' '}
                        {new Date(item.submittedAt).toLocaleString()}
                      </p>

                      {item.proposedFooter && (
                        <div className="p-2.5 rounded-lg bg-[#070A0F] border border-slate-800 text-[11px] text-slate-300 space-y-1">
                          <div><span className="text-slate-500">Copyright:</span> {item.proposedFooter.copyrightText}</div>
                          <div><span className="text-slate-500">Address:</span> {item.proposedFooter.institutionalAddress}</div>
                          <div><span className="text-slate-500">Email:</span> {item.proposedFooter.email}</div>
                          <div><span className="text-slate-500">Phone:</span> {item.proposedFooter.phoneNumber}</div>
                        </div>
                      )}

                      {item.status === 'pending_proprietor_approval' && accessPolicy.canApprovePendingChanges && (
                        <div className="space-y-2 pt-1 border-t border-slate-800">
                          <input
                            type="text"
                            value={reviewNotesMap[item.approvalId] || ''}
                            onChange={(e) =>
                              setReviewNotesMap(prev => ({ ...prev, [item.approvalId]: e.target.value }))
                            }
                            placeholder="Optional Proprietor review note..."
                            className="w-full bg-[#070A0F] border border-slate-700 rounded-lg px-2.5 py-1.5 text-[11px] text-white placeholder-slate-500"
                          />
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              disabled={reviewingId === item.approvalId}
                              onClick={() => void handleApproveChange(item.approvalId)}
                              className="flex-1 py-1.5 px-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-bold transition-colors disabled:opacity-50"
                            >
                              Approve &amp; Publish Live
                            </button>
                            <button
                              type="button"
                              disabled={reviewingId === item.approvalId}
                              onClick={() => void handleRejectChange(item.approvalId)}
                              className="py-1.5 px-2.5 rounded-lg bg-rose-950 hover:bg-rose-900 border border-rose-700 text-rose-200 text-[11px] font-bold transition-colors disabled:opacity-50"
                            >
                              Reject
                            </button>
                          </div>
                        </div>
                      )}

                      {item.reviewNotes && item.status !== 'pending_proprietor_approval' && (
                        <p className="text-[10px] text-slate-400 border-t border-slate-800 pt-1.5">
                          Review note: {item.reviewNotes}
                        </p>
                      )}
                    </div>
                  ))
                )}
              </div>
            )}

            {/* SUBTAB: VERSION HISTORY & ROLLBACK */}
            {activeSubTab === 'versions' && (
              <div className="space-y-3">
                <div className="flex items-center justify-between pb-2 border-b border-slate-800">
                  <span className="font-bold text-white">Snapshot Version History</span>
                  <span className="text-[11px] text-slate-400">PostgreSQL Immutable Log</span>
                </div>

                {versions.length === 0 ? (
                  <p className="text-slate-400 text-xs">No version history recorded yet.</p>
                ) : (
                  versions.slice().reverse().map(ver => (
                    <div key={ver.versionId} className="p-3 bg-slate-900 border border-slate-800 rounded-xl space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="font-bold text-white text-xs">Version v{ver.versionNumber}</span>
                        <span className="text-[10px] text-slate-400">
                          {new Date(ver.publishedAt).toLocaleDateString()}
                        </span>
                      </div>
                      <p className="text-slate-300 text-[11px]">{ver.changelog}</p>
                      <div className="pt-2 border-t border-slate-800 flex items-center justify-between">
                        <span className="text-[10px] text-slate-500">By: {ver.publishedBy}</span>
                        {accessPolicy.canApprovePendingChanges && (
                          <button
                            onClick={() => setPendingConfirm({ type: 'rollback', versionNumber: ver.versionNumber })}
                            className="px-2 py-1 bg-amber-500/20 text-amber-300 hover:bg-amber-500/30 rounded text-[10px] font-bold transition-all"
                          >
                            Rollback
                          </button>
                        )}
                      </div>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        </aside>

        {/* Right Side: Live Responsive Preview Canvas */}
        <main className="flex-1 bg-slate-950/80 overflow-y-auto flex justify-center p-4">
          <div className={`${previewWidthClass} transition-all duration-300`}>
            {draftConfig ? (
              <InstanceBrandedHomepage
                config={draftConfig}
                onEnterWorkspace={onEnterWorkspace}
                isAdminUser={false}
                actorRole="preview"
              />
            ) : (
              <div className="p-12 text-center text-slate-500">No preview available</div>
            )}
          </div>
        </main>
      </div>

      {/* Direct Edit Footer Modal inside Visual Editor */}
      {draftConfig && accessPolicy.canEditInstanceFooter && (
        <EditFooterModal
          isOpen={isFooterModalOpen}
          title={`Edit Footer — ${draftConfig.branding.institutionName}`}
          subtitle={
            accessPolicy.requiresProprietorApproval
              ? 'ICT footer edits are queued for School Proprietor approval before going live.'
              : 'Modify copyright text, institutional address, email, and phone number. Changes publish directly.'
          }
          accentTone="amber"
          requiresApproval={accessPolicy.requiresProprietorApproval}
          initialValues={{
            copyrightText: draftConfig.contact.copyrightText || `© ${new Date().getFullYear()} ${draftConfig.branding.institutionName}. All rights reserved.`,
            institutionalAddress: formatFooterAddress(draftConfig.contact),
            email: draftConfig.contact.primaryEmail,
            phoneNumber: draftConfig.contact.primaryPhone
          }}
          onLiveChange={
            accessPolicy.requiresProprietorApproval
              ? undefined
              : (vals) => {
                  setDraftConfig(prev =>
                    prev
                      ? {
                          ...prev,
                          contact: {
                            ...prev.contact,
                            addressText: vals.institutionalAddress,
                            city: '',
                            state: '',
                            primaryEmail: vals.email,
                            primaryPhone: vals.phoneNumber,
                            copyrightText: vals.copyrightText
                          }
                        }
                      : prev
                  );
                }
          }
          onSave={async (vals) => {
            const res = await homepageClient.updateInstanceFooter(instanceId, vals, clientActorContext);
            setIsFooterModalOpen(false);
            if (res.pendingApproval) {
              setFeedbackMsg({
                text:
                  res.message ||
                  'Footer edit submitted for Proprietor approval — live public footer remains unchanged until approved.',
                type: 'success'
              });
              await loadEditorData();
              setActiveSubTab('approvals');
            } else {
              setPublishedConfig(res.config);
              setDraftConfig(JSON.parse(JSON.stringify(res.config)));
              setFeedbackMsg({ text: 'Footer updated and published live.', type: 'success' });
            }
          }}
          onCancel={() => setIsFooterModalOpen(false)}
        />
      )}
    </div>
  );
};
