import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  ClipboardList,
  Lock,
  Mic,
  MicOff,
  RefreshCw,
  Send,
  Settings2,
  ShieldCheck,
  Sparkles,
  Volume2,
  VolumeX
} from 'lucide-react';
import type {
  SchoolSilConfiguration,
  SilAuditEventRecord,
  SilAuthorizedActionProposal,
  SilKnowledgeSourceId,
  SilModuleContextId,
  SilReadinessAssessment,
  SilReadinessState,
  SilRoleIntelligenceProfile,
  SilUsageSummary
} from '../../packages/shared-types/src/schoolIntelligenceLayer';
import { silClient, SilClientError } from '../services/silClient';

export interface SchoolIntelligenceWorkspaceProps {
  readonly schoolId: string;
  readonly schoolName: string;
  readonly instanceId?: string;
  readonly userRole: string;
  readonly userName?: string;
  readonly authToken?: string | null;
  readonly initialModuleContext?: SilModuleContextId;
  /** Optional preloaded config/readiness for deterministic SSR & unit testing */
  readonly initialConfig?: SchoolSilConfiguration | null;
  readonly initialReadiness?: SilReadinessAssessment | null;
  readonly initialRoleProfile?: SilRoleIntelligenceProfile | null;
  readonly initialCanManageSettings?: boolean;
}

interface ChatMessageItem {
  readonly id: string;
  readonly sender: 'user' | 'sil' | 'system';
  readonly text: string;
  readonly timestamp: string;
  readonly inputChannel?: 'text' | 'voice_transcript';
  readonly groundedSources?: readonly SilKnowledgeSourceId[];
  readonly capabilityLevel?: string;
  readonly modelId?: string;
  readonly proposedAction?: SilAuthorizedActionProposal | null;
  readonly securityNotice?: string | null;
}

const MODULE_CONTEXT_OPTIONS: readonly { id: SilModuleContextId; label: string }[] = [
  { id: 'general', label: 'General School Workspace' },
  { id: 'command_center', label: 'Leadership Command Center' },
  { id: 'lesson_planning', label: 'Academics & Lesson Planning' },
  { id: 'examinations_cbt', label: 'Examinations & CBT' },
  { id: 'student_learning', label: 'Student Study Tutor' },
  { id: 'parent_portal', label: 'Parent Progress Portal' },
  { id: 'finance_bursary', label: 'Finance & Bursary' },
  { id: 'library', label: 'Library & Learning Resources' },
  { id: 'ict_administration', label: 'ICT Administration' },
  { id: 'logistics_operations', label: 'Transport, Boarding & Logistics' }
];

const KNOWLEDGE_SOURCE_LABELS: Record<SilKnowledgeSourceId, string> = {
  school_profile: 'School Profile & Identity',
  curriculum_subjects: 'Approved Curriculum & Subjects',
  school_policies: 'School Policies & Handbooks',
  timetables: 'Timetables & Class Schedules',
  approved_textbooks: 'Approved Textbooks & Materials',
  academic_records: 'Authorised Academic Records',
  school_announcements: 'School Announcements',
  operational_records: 'Operational & Attendance Records',
  financial_summaries: 'Finance & Bursary Summaries',
  exam_and_cbt_bank: 'Examinations & CBT Bank',
  library_catalog: 'Library Catalogue & Resources',
  logistics_transport_boarding: 'Transport, Boarding & Gate Operations'
};

function readinessBadgeStyle(status: SilReadinessState): string {
  switch (status) {
    case 'READY':
      return 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800';
    case 'DEGRADED':
      return 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-800';
    case 'CONFIGURING':
    case 'PENDING_VERIFICATION':
      return 'bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-950/50 dark:text-sky-300 dark:border-sky-800';
    default:
      return 'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/50 dark:text-rose-300 dark:border-rose-800';
  }
}

function getSpeechRecognitionCtor(): (new () => {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: ((ev: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}) | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as Record<string, unknown>;
  return (w.SpeechRecognition || w.webkitSpeechRecognition || null) as ReturnType<
    typeof getSpeechRecognitionCtor
  >;
}

export const SchoolIntelligenceWorkspace: React.FC<SchoolIntelligenceWorkspaceProps> = ({
  schoolId,
  schoolName,
  instanceId,
  userRole,
  userName,
  authToken,
  initialModuleContext = 'general',
  initialConfig = null,
  initialReadiness = null,
  initialRoleProfile = null,
  initialCanManageSettings = false
}) => {
  const [activeView, setActiveView] = useState<'assistant' | 'admin'>('assistant');
  const [loading, setLoading] = useState(!initialConfig);
  const [notConfigured, setNotConfigured] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  const [config, setConfig] = useState<SchoolSilConfiguration | null>(initialConfig);
  const [readiness, setReadiness] = useState<SilReadinessAssessment | null>(initialReadiness);
  const [roleProfile, setRoleProfile] = useState<SilRoleIntelligenceProfile | null>(initialRoleProfile);
  const [canManageSettings, setCanManageSettings] = useState<boolean>(initialCanManageSettings);
  const [allKnowledgeSources, setAllKnowledgeSources] = useState<readonly SilKnowledgeSourceId[]>(
    Object.keys(KNOWLEDGE_SOURCE_LABELS) as SilKnowledgeSourceId[]
  );
  const [platformBoundaries, setPlatformBoundaries] = useState<readonly string[]>([
    'Central Gemini / Vertex AI gateway & GCP service account identity',
    'Commercial entitlement & subscription usage quotas',
    'CFIPRE mandatory SIL readiness verification gates',
    'Cross-school tenant isolation & RBAC permission authority'
  ]);
  const [usage, setUsage] = useState<SilUsageSummary | null>(null);
  const [auditEvents, setAuditEvents] = useState<SilAuditEventRecord[]>([]);

  // Chat state
  const [moduleContext, setModuleContext] = useState<SilModuleContextId>(initialModuleContext);
  const [conversationId, setConversationId] = useState<string | undefined>(undefined);
  const [messages, setMessages] = useState<ChatMessageItem[]>([]);
  const [draftMessage, setDraftMessage] = useState('');
  const [sending, setSending] = useState(false);
  const [executingActionId, setExecutingActionId] = useState<string | null>(null);
  const [voiceActive, setVoiceActive] = useState(false);
  const [speakResponses, setSpeakResponses] = useState(false);
  const recognitionRef = useRef<{ stop: () => void } | null>(null);

  // Admin form state
  const [displayNameDraft, setDisplayNameDraft] = useState(initialConfig?.displayName ?? '');
  const [savingName, setSavingName] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const [verifyingReadiness, setVerifyingReadiness] = useState(false);
  const [provisioningSil, setProvisioningSil] = useState(false);

  const loadSilWorkspace = useCallback(async () => {
    setLoading(true);
    setErrorBanner(null);
    setNotConfigured(false);
    try {
      const cfg = await silClient.getConfig(authToken);
      setConfig(cfg.config);
      setReadiness(cfg.readiness);
      setRoleProfile(cfg.activeRoleProfile);
      setCanManageSettings(cfg.canManageSettings);
      setAllKnowledgeSources(cfg.allKnowledgeSources);
      setPlatformBoundaries(cfg.platformControlledBoundaries);
      setDisplayNameDraft(cfg.config.displayName);

      const [usageRes, auditRes] = await Promise.allSettled([
        silClient.getUsage(authToken),
        cfg.canManageSettings ? silClient.getAuditEvents(authToken, 30) : Promise.resolve([])
      ]);
      if (usageRes.status === 'fulfilled') setUsage(usageRes.value);
      if (auditRes.status === 'fulfilled') setAuditEvents(auditRes.value);
    } catch (err) {
      if (err instanceof SilClientError && err.code === 'SIL_NOT_CONFIGURED') {
        setNotConfigured(true);
        try {
          const cap = await silClient.getCapabilities(authToken);
          setRoleProfile(cap.activeRoleProfile);
          setCanManageSettings(cap.canManageSettings);
        } catch {
          // Ignore secondary capability lookup failure
        }
      } else {
        setErrorBanner(err instanceof Error ? err.message : 'Unable to load School Intelligence Layer.');
      }
    } finally {
      setLoading(false);
    }
  }, [authToken]);

  useEffect(() => {
    if (!initialConfig) {
      void loadSilWorkspace();
    }
  }, [initialConfig, loadSilWorkspace]);

  const effectiveDisplayName = config?.displayName || `${schoolName} Intelligence`;
  const readinessStatus: SilReadinessState =
    readiness?.status ?? config?.readinessStatus ?? (notConfigured ? 'NOT_CONFIGURED' : 'PENDING_VERIFICATION');

  const handleProvisionSil = async () => {
    setProvisioningSil(true);
    setErrorBanner(null);
    setStatusNotice(null);
    try {
      const result = await silClient.provision(
        { schoolName, preferredDisplayName: displayNameDraft.trim() || undefined },
        authToken
      );
      setConfig(result.config);
      setReadiness(result.readiness);
      setDisplayNameDraft(result.config.displayName);
      setNotConfigured(false);
      setStatusNotice(`Initialized ${result.config.displayName} (CFIPRE status: ${result.readiness.status}).`);
      void loadSilWorkspace();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Could not provision School Intelligence Layer.');
    } finally {
      setProvisioningSil(false);
    }
  };

  const handleSendMessage = async (
    overrideText?: string,
    inputChannel: 'text' | 'voice_transcript' = 'text'
  ) => {
    const content = (overrideText ?? draftMessage).trim();
    if (!content || sending) return;
    setErrorBanner(null);
    setSending(true);
    if (!overrideText) setDraftMessage('');

    const userMsg: ChatMessageItem = {
      id: `u_${Date.now()}`,
      sender: 'user',
      text: content,
      timestamp: new Date().toISOString(),
      inputChannel
    };
    setMessages(prev => [...prev, userMsg]);

    try {
      const response = await silClient.sendChatMessage(
        {
          message: content,
          moduleContext,
          conversationId,
          inputChannel
        },
        authToken
      );
      setConversationId(response.conversationId);
      const replyItem: ChatMessageItem = {
        id: `sil_${Date.now()}`,
        sender: 'sil',
        text: response.reply,
        timestamp: response.timestamp,
        groundedSources: response.groundedSources,
        capabilityLevel: response.capabilityLevelUsed,
        modelId: response.modelId,
        proposedAction: response.proposedAction,
        securityNotice: response.securityNotice
      };
      setMessages(prev => [...prev, replyItem]);

      if (speakResponses && typeof window !== 'undefined' && 'speechSynthesis' in window) {
        try {
          const utterance = new SpeechSynthesisUtterance(response.reply.slice(0, 600));
          window.speechSynthesis.cancel();
          window.speechSynthesis.speak(utterance);
        } catch {
          // Ignore browser TTS issues
        }
      }

      // Refresh usage meter silently
      silClient.getUsage(authToken).then(setUsage).catch(() => {});
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'SIL request failed.';
      setMessages(prev => [
        ...prev,
        {
          id: `err_${Date.now()}`,
          sender: 'system',
          text: msg,
          timestamp: new Date().toISOString()
        }
      ]);
    } finally {
      setSending(false);
    }
  };

  const handleToggleVoice = () => {
    if (voiceActive) {
      recognitionRef.current?.stop();
      setVoiceActive(false);
      return;
    }
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) {
      setErrorBanner('Voice input is not supported in this browser. Type your request below.');
      return;
    }
    const recognition = new Ctor();
    recognition.lang = 'en-US';
    recognition.interimResults = false;
    recognition.maxAlternatives = 1;
    recognition.onresult = event => {
      const transcript = event.results?.[0]?.[0]?.transcript?.trim();
      if (transcript) {
        void handleSendMessage(transcript, 'voice_transcript');
      }
    };
    recognition.onerror = () => {
      setVoiceActive(false);
    };
    recognition.onend = () => {
      setVoiceActive(false);
    };
    recognitionRef.current = recognition;
    setVoiceActive(true);
    recognition.start();
  };

  const handleConfirmAuthorizedAction = async (proposal: SilAuthorizedActionProposal) => {
    setExecutingActionId(proposal.actionId);
    setErrorBanner(null);
    try {
      const result = await silClient.executeAuthorizedAction(
        {
          actionId: proposal.actionId,
          confirmed: true,
          parameters: proposal.parameters
        },
        authToken
      );
      setMessages(prev => [
        ...prev,
        {
          id: `act_${Date.now()}`,
          sender: 'system',
          text: `${result.message} (Verified permission: ${result.verifiedPermission}, Audit ID: ${result.auditEventId})`,
          timestamp: new Date().toISOString()
        }
      ]);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Authorised action could not be completed.');
    } finally {
      setExecutingActionId(null);
    }
  };

  const handleSaveDisplayName = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!displayNameDraft.trim()) return;
    setSavingName(true);
    setErrorBanner(null);
    setStatusNotice(null);
    try {
      const updated = await silClient.updateDisplayName(displayNameDraft.trim(), authToken);
      setConfig(updated);
      setDisplayNameDraft(updated.displayName);
      setStatusNotice(`Updated SIL display name to "${updated.displayName}". Effective immediately across all school roles.`);
      silClient.getAuditEvents(authToken, 30).then(setAuditEvents).catch(() => {});
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Could not update SIL display name.');
    } finally {
      setSavingName(false);
    }
  };

  const handleToggleOptionalCapability = async (
    key: keyof SchoolSilConfiguration['preferences']['optionalCapabilities']
  ) => {
    if (!config || !canManageSettings) return;
    setSavingSettings(true);
    setErrorBanner(null);
    setStatusNotice(null);
    try {
      const nextValue = !config.preferences.optionalCapabilities[key];
      const updated = await silClient.updateSettings(
        {
          preferences: {
            optionalCapabilities: {
              ...config.preferences.optionalCapabilities,
              [key]: nextValue
            }
          }
        },
        authToken
      );
      setConfig(updated);
      setStatusNotice('Updated school SIL capability settings.');
      silClient.getAuditEvents(authToken, 30).then(setAuditEvents).catch(() => {});
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Could not update SIL settings.');
    } finally {
      setSavingSettings(false);
    }
  };

  const handleToggleKnowledgeSource = async (sourceId: SilKnowledgeSourceId) => {
    if (!config || !canManageSettings) return;
    const current = config.knowledgeContext.enabledSources;
    const exists = current.includes(sourceId);
    const next = exists ? current.filter(s => s !== sourceId) : [...current, sourceId];
    if (next.length === 0) {
      setErrorBanner('At least one authorised school knowledge source must remain enabled.');
      return;
    }
    setSavingSettings(true);
    setErrorBanner(null);
    try {
      const updated = await silClient.updateSettings({ enabledKnowledgeSources: next }, authToken);
      setConfig(updated);
      setStatusNotice('Updated authorised school knowledge sources.');
      silClient.getAuditEvents(authToken, 30).then(setAuditEvents).catch(() => {});
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Could not update knowledge sources.');
    } finally {
      setSavingSettings(false);
    }
  };

  const handleVerifyReadiness = async () => {
    setVerifyingReadiness(true);
    setErrorBanner(null);
    setStatusNotice(null);
    try {
      const latest = await silClient.verifyReadiness(authToken);
      setReadiness(latest);
      const passedCount = latest.checks.filter(c => c.passed).length;
      setStatusNotice(
        `CFIPRE SIL verification completed: ${latest.status} (${passedCount}/${latest.checks.length} checks passed).`
      );
      if (canManageSettings) {
        silClient.getAuditEvents(authToken, 30).then(setAuditEvents).catch(() => {});
      }
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'CFIPRE SIL readiness verification failed.');
    } finally {
      setVerifyingReadiness(false);
    }
  };

  const usagePercent =
    usage && usage.monthlyTokenLimit > 0
      ? Math.min(100, Math.round((usage.totalTokensInPeriod / usage.monthlyTokenLimit) * 100))
      : 0;

  return (
    <div className="space-y-6" data-testid="school-intelligence-workspace">
      {/* Header Bar */}
      <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 shadow-sm">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
          <div className="flex items-start gap-3.5">
            <div className="w-11 h-11 rounded-xl bg-indigo-600 text-white flex items-center justify-center shrink-0 shadow-sm">
              <Sparkles className="w-5 h-5" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2.5">
                <h1 className="text-xl font-bold text-slate-900 dark:text-white tracking-tight">
                  {effectiveDisplayName}
                </h1>
                <span
                  className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md border text-xs font-semibold ${readinessBadgeStyle(readinessStatus)}`}
                >
                  {readinessStatus === 'READY' ? (
                    <CheckCircle2 className="w-3.5 h-3.5" />
                  ) : (
                    <AlertTriangle className="w-3.5 h-3.5" />
                  )}
                  CFIPRE SIL: {readinessStatus}
                </span>
              </div>
              <p className="text-sm text-slate-600 dark:text-slate-400 mt-1">
                {schoolName} • Role Profile:{' '}
                <strong className="text-slate-900 dark:text-slate-200">
                  {roleProfile?.displayName || userRole.replace(/_/g, ' ')}
                </strong>
                {userName ? ` • Signed in as ${userName}` : ''}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setActiveView('assistant')}
              className={`inline-flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-semibold transition-colors ${
                activeView === 'assistant'
                  ? 'bg-indigo-600 text-white shadow-sm'
                  : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
              }`}
            >
              <Bot className="w-4 h-4" />
              Assistant Workspace
            </button>
            <button
              type="button"
              onClick={() => setActiveView('admin')}
              className={`inline-flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-semibold transition-colors ${
                activeView === 'admin'
                  ? 'bg-indigo-600 text-white shadow-sm'
                  : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
              }`}
            >
              <Settings2 className="w-4 h-4" />
              {canManageSettings ? 'SIL Settings & Readiness' : 'Readiness & Boundaries'}
            </button>
          </div>
        </div>

        {errorBanner && (
          <div className="mt-4 rounded-xl border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 px-4 py-3 text-sm text-rose-700 dark:text-rose-300">
            {errorBanner}
          </div>
        )}
        {statusNotice && (
          <div className="mt-4 rounded-xl border border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 px-4 py-3 text-sm text-emerald-700 dark:text-emerald-300">
            {statusNotice}
          </div>
        )}
      </div>

      {/* Unconfigured Bootstrap State (honest NOT_CONFIGURED reporting) */}
      {!loading && notConfigured && (
        <div className="rounded-2xl border border-amber-200 dark:border-amber-800 bg-amber-50/70 dark:bg-amber-950/30 p-6 space-y-4">
          <div className="flex items-start gap-3">
            <AlertTriangle className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
            <div>
              <h2 className="text-base font-bold text-slate-900 dark:text-white">
                School Intelligence Layer Not Yet Provisioned
              </h2>
              <p className="text-sm text-slate-700 dark:text-slate-300 mt-1">
                Every newly provisioned school receives SIL automatically. This existing school instance ({instanceId || schoolId}) has not yet completed SIL initialization.
              </p>
            </div>
          </div>
          {canManageSettings ? (
            <div className="flex flex-col sm:flex-row gap-3">
              <input
                type="text"
                value={displayNameDraft}
                onChange={e => setDisplayNameDraft(e.target.value)}
                placeholder={`Optional SIL name (default: ${schoolName} Intelligence)`}
                className="flex-1 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3.5 py-2 text-sm text-slate-900 dark:text-white"
              />
              <button
                type="button"
                disabled={provisioningSil}
                onClick={handleProvisionSil}
                className="inline-flex items-center justify-center gap-2 px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-semibold disabled:opacity-60"
              >
                <Sparkles className="w-4 h-4" />
                {provisioningSil ? 'Initializing SIL…' : 'Initialize School Intelligence Layer'}
              </button>
            </div>
          ) : (
            <p className="text-xs text-slate-600 dark:text-slate-400">
              Please contact your school Proprietor, Principal, or ICT Administrator to initialize SIL.
            </p>
          )}
        </div>
      )}

      {/* Main Content */}
      {loading ? (
        <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-8 text-center text-sm text-slate-500">
          Loading {effectiveDisplayName} and CFIPRE readiness status…
        </div>
      ) : activeView === 'assistant' && !notConfigured ? (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* Conversation Pane */}
          <div className="lg:col-span-8 flex flex-col rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-sm overflow-hidden min-h-[540px]">
            {/* Context Bar */}
            <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/50 flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <label htmlFor="sil-module-context" className="text-xs font-semibold text-slate-600 dark:text-slate-400">
                  Module Context:
                </label>
                <select
                  id="sil-module-context"
                  value={moduleContext}
                  onChange={e => setModuleContext(e.target.value as SilModuleContextId)}
                  className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-slate-800 dark:text-slate-200"
                >
                  {MODULE_CONTEXT_OPTIONS.map(opt => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setSpeakResponses(prev => !prev)}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
                  title="Toggle spoken responses"
                >
                  {speakResponses ? <Volume2 className="w-3.5 h-3.5 text-indigo-600" /> : <VolumeX className="w-3.5 h-3.5" />}
                  {speakResponses ? 'Voice Reply On' : 'Voice Reply Off'}
                </button>
              </div>
            </div>

            {/* Messages */}
            <div className="flex-1 overflow-y-auto p-5 space-y-4">
              {messages.length === 0 ? (
                <div className="space-y-4 py-4">
                  <div className="rounded-xl border border-indigo-100 dark:border-indigo-900/60 bg-indigo-50/60 dark:bg-indigo-950/30 p-4">
                    <div className="text-sm font-semibold text-slate-900 dark:text-white">
                      Welcome to {effectiveDisplayName}
                    </div>
                    <p className="text-xs text-slate-600 dark:text-slate-300 mt-1">
                      Role-aware school intelligence isolated strictly to your school and verified{' '}
                      {roleProfile?.displayName || userRole.replace(/_/g, ' ')} permissions.
                    </p>
                  </div>
                  {roleProfile?.suggestedPrompts && roleProfile.suggestedPrompts.length > 0 && (
                    <div>
                      <div className="text-xs font-semibold uppercase tracking-wider text-slate-500 mb-2">
                        Suggested for {roleProfile.displayName}
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                        {roleProfile.suggestedPrompts.map(prompt => (
                          <button
                            key={prompt}
                            type="button"
                            onClick={() => void handleSendMessage(prompt, 'text')}
                            className="text-left rounded-xl border border-slate-200 dark:border-slate-800 hover:border-indigo-300 dark:hover:border-indigo-700 bg-slate-50/70 dark:bg-slate-950/40 px-3.5 py-2.5 text-xs text-slate-700 dark:text-slate-300 transition-colors"
                          >
                            {prompt}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                messages.map(msg => (
                  <div
                    key={msg.id}
                    className={`flex flex-col ${
                      msg.sender === 'user' ? 'items-end' : 'items-start'
                    }`}
                  >
                    <div
                      className={`max-w-[85%] rounded-2xl px-4 py-3 text-sm leading-relaxed ${
                        msg.sender === 'user'
                          ? 'bg-indigo-600 text-white'
                          : msg.sender === 'system'
                            ? 'bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-amber-900 dark:text-amber-200'
                            : 'bg-slate-100 dark:bg-slate-800/80 text-slate-900 dark:text-slate-100'
                      }`}
                    >
                      <div className="whitespace-pre-wrap">{msg.text}</div>

                      {msg.groundedSources && msg.groundedSources.length > 0 && (
                        <div className="mt-2.5 pt-2 border-t border-slate-200/70 dark:border-slate-700/70 flex flex-wrap gap-1.5">
                          {msg.groundedSources.map(src => (
                            <span
                              key={src}
                              className="text-[11px] px-2 py-0.5 rounded bg-white/80 dark:bg-slate-900/70 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700"
                            >
                              {KNOWLEDGE_SOURCE_LABELS[src] || src}
                            </span>
                          ))}
                        </div>
                      )}

                      {msg.securityNotice && (
                        <div className="mt-2 text-xs font-medium text-amber-700 dark:text-amber-300">
                          {msg.securityNotice}
                        </div>
                      )}

                      {msg.proposedAction && (
                        <div className="mt-3 rounded-xl border border-indigo-200 dark:border-indigo-800 bg-white dark:bg-slate-900 p-3 space-y-2">
                          <div className="text-xs font-bold text-slate-900 dark:text-white">
                            Authorised Action Proposal: {msg.proposedAction.title}
                          </div>
                          <p className="text-xs text-slate-600 dark:text-slate-400">
                            {msg.proposedAction.description}
                          </p>
                          <button
                            type="button"
                            disabled={executingActionId === msg.proposedAction.actionId}
                            onClick={() => void handleConfirmAuthorizedAction(msg.proposedAction!)}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold disabled:opacity-60"
                          >
                            <ShieldCheck className="w-3.5 h-3.5" />
                            {executingActionId === msg.proposedAction.actionId
                              ? 'Verifying RBAC & Executing…'
                              : 'Confirm & Execute Action'}
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>

            {/* Composer */}
            <form
              onSubmit={e => {
                e.preventDefault();
                void handleSendMessage();
              }}
              className="p-3.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50 flex items-center gap-2"
            >
              {config?.preferences.voiceInteractionEnabled !== false && (
                <button
                  type="button"
                  onClick={handleToggleVoice}
                  className={`p-2.5 rounded-xl border transition-colors ${
                    voiceActive
                      ? 'bg-rose-600 border-rose-600 text-white'
                      : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                  title={voiceActive ? 'Stop listening' : 'Speak to SIL'}
                >
                  {voiceActive ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
                </button>
              )}
              <input
                type="text"
                value={draftMessage}
                onChange={e => setDraftMessage(e.target.value)}
                placeholder={`Ask ${effectiveDisplayName}…`}
                disabled={sending}
                className="flex-1 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3.5 py-2.5 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
              />
              <button
                type="submit"
                disabled={sending || !draftMessage.trim()}
                className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-semibold disabled:opacity-50"
              >
                <Send className="w-4 h-4" />
                {sending ? 'Sending…' : 'Send'}
              </button>
            </form>
          </div>

          {/* Right Context & Usage Sidebar */}
          <div className="lg:col-span-4 space-y-4">
            <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 space-y-3">
              <div className="text-xs font-bold uppercase tracking-wider text-slate-500">
                Active Role Scope
              </div>
              <div className="text-sm font-semibold text-slate-900 dark:text-white">
                {roleProfile?.displayName || userRole}
              </div>
              <div className="space-y-1.5 text-xs text-slate-600 dark:text-slate-400">
                <div>
                  Capability Levels:{' '}
                  <strong className="text-slate-900 dark:text-slate-200">
                    {(roleProfile?.allowedCapabilityLevels ?? ['understand_and_explain'])
                      .map(lvl => lvl.replace(/_/g, ' '))
                      .join(' • ')}
                  </strong>
                </div>
                {roleProfile?.requiresGuardianScope && (
                  <div className="text-emerald-700 dark:text-emerald-400 font-medium">
                    Strictly restricted to your linked wards only.
                  </div>
                )}
              </div>
              <div>
                <div className="text-[11px] font-semibold text-slate-500 mb-1.5">
                  Authorised School Sources
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {(roleProfile?.allowedKnowledgeSources ?? []).map(src => (
                    <span
                      key={src}
                      className="text-[11px] px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300"
                    >
                      {KNOWLEDGE_SOURCE_LABELS[src] || src}
                    </span>
                  ))}
                </div>
              </div>
            </div>

            {/* Subscription-Bound Usage Meter */}
            <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold uppercase tracking-wider text-slate-500">
                  School AI Usage &amp; Quota
                </span>
                <span className="text-xs font-semibold tabular-nums text-indigo-600 dark:text-indigo-400">
                  {usagePercent}%
                </span>
              </div>
              <div className="h-2 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                <div
                  className={`h-full rounded-full transition-all ${
                    usage?.quotaExceeded
                      ? 'bg-rose-600'
                      : usage?.softCapReached
                        ? 'bg-amber-500'
                        : 'bg-indigo-600'
                  }`}
                  style={{ width: `${usagePercent}%` }}
                />
              </div>
              <dl className="grid grid-cols-2 gap-2 text-xs">
                <div className="rounded-lg bg-slate-50 dark:bg-slate-950/50 p-2.5">
                  <dt className="text-slate-500">Requests Today</dt>
                  <dd className="font-bold tabular-nums text-slate-900 dark:text-white mt-0.5">
                    {usage ? `${usage.totalRequestsToday} / ${usage.dailyRequestLimit}` : '—'}
                  </dd>
                </div>
                <div className="rounded-lg bg-slate-50 dark:bg-slate-950/50 p-2.5">
                  <dt className="text-slate-500">Period Tokens</dt>
                  <dd className="font-bold tabular-nums text-slate-900 dark:text-white mt-0.5">
                    {usage
                      ? `${usage.totalTokensInPeriod.toLocaleString()} / ${usage.monthlyTokenLimit.toLocaleString()}`
                      : '—'}
                  </dd>
                </div>
              </dl>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                AI usage is governed by your school&apos;s active subscription entitlement ({config?.entitlement.planReference || 'standard plan'}).
              </p>
            </div>
          </div>
        </div>
      ) : (
        /* Administration, CFIPRE Readiness & Audit View */
        <div className="space-y-6">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            {/* School-Selectable Display Name */}
            <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-4">
              <div>
                <h2 className="text-base font-bold text-slate-900 dark:text-white">
                  School-Selected SIL Identity
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                  Authorised school leaders may rename the assistant anytime without redeploying. The underlying technical identity remains immutable.
                </p>
              </div>
              <form onSubmit={handleSaveDisplayName} className="space-y-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    SIL Display Name
                  </label>
                  <input
                    type="text"
                    value={displayNameDraft}
                    onChange={e => setDisplayNameDraft(e.target.value)}
                    disabled={!canManageSettings || savingName}
                    maxLength={60}
                    className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2 text-sm text-slate-900 dark:text-white disabled:opacity-60"
                  />
                </div>
                <div className="text-xs text-slate-500 dark:text-slate-400 font-mono">
                  Immutable Service ID: {config?.silServiceIdentity || 'Not assigned'}
                </div>
                {canManageSettings && (
                  <button
                    type="submit"
                    disabled={savingName || !displayNameDraft.trim()}
                    className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold disabled:opacity-50"
                  >
                    {savingName ? 'Saving…' : 'Save Display Name'}
                  </button>
                )}
              </form>
            </div>

            {/* Platform-Controlled Security Boundaries (Read-Only) */}
            <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-3">
              <div className="flex items-center gap-2">
                <Lock className="w-4 h-4 text-slate-500" />
                <h2 className="text-base font-bold text-slate-900 dark:text-white">
                  Platform-Controlled Boundaries
                </h2>
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Managed centrally by Curriculum Server Unified Backend and CFIPRE; read-only for school accounts:
              </p>
              <ul className="space-y-2 text-xs text-slate-700 dark:text-slate-300">
                {platformBoundaries.map(item => (
                  <li key={item} className="flex items-start gap-2">
                    <ShieldCheck className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            </div>
          </div>

          {/* School-Controlled Optional Capabilities & Knowledge Sources */}
          {config && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-3">
                <h2 className="text-base font-bold text-slate-900 dark:text-white">
                  Optional School Capabilities
                </h2>
                <div className="space-y-2.5">
                  {(
                    [
                      ['studentStudyTutor', 'Student Study Tutor (Curriculum-Aligned)'],
                      ['parentProgressAssistant', 'Parent Progress Assistant (Linked Wards Only)'],
                      ['teacherLessonCopilot', 'Teacher Lesson & Assessment Copilot'],
                      ['executiveAnalyticsBriefs', 'Executive Leadership Analytics Briefs'],
                      ['authorizedWorkflowActions', 'Confirmation-Gated Authorised Actions']
                    ] as const
                  ).map(([key, label]) => {
                    const enabled = config.preferences.optionalCapabilities[key];
                    return (
                      <label
                        key={key}
                        className="flex items-center justify-between gap-3 rounded-xl border border-slate-200 dark:border-slate-800 px-3.5 py-2.5 text-xs"
                      >
                        <span className="font-medium text-slate-800 dark:text-slate-200">{label}</span>
                        <input
                          type="checkbox"
                          checked={enabled}
                          disabled={!canManageSettings || savingSettings}
                          onChange={() => void handleToggleOptionalCapability(key)}
                          className="h-4 w-4 accent-indigo-600"
                        />
                      </label>
                    );
                  })}
                </div>
              </div>

              <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-3">
                <h2 className="text-base font-bold text-slate-900 dark:text-white">
                  Authorised School Knowledge Sources
                </h2>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {allKnowledgeSources.map(src => {
                    const enabled = config.knowledgeContext.enabledSources.includes(src);
                    return (
                      <label
                        key={src}
                        className="flex items-center gap-2 rounded-xl border border-slate-200 dark:border-slate-800 px-3 py-2 text-xs"
                      >
                        <input
                          type="checkbox"
                          checked={enabled}
                          disabled={!canManageSettings || savingSettings}
                          onChange={() => void handleToggleKnowledgeSource(src)}
                          className="h-4 w-4 accent-indigo-600 shrink-0"
                        />
                        <span className="text-slate-700 dark:text-slate-300 truncate">
                          {KNOWLEDGE_SOURCE_LABELS[src] || src}
                        </span>
                      </label>
                    );
                  })}
                </div>
              </div>
            </div>
          )}

          {/* Authoritative CFIPRE SIL Readiness Verification */}
          <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-bold text-slate-900 dark:text-white">
                  CFIPRE SIL Readiness Verification
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Authoritative readiness state verified independently by CFIPRE across all 15 mandatory SIL checks.
                </p>
              </div>
              <button
                type="button"
                disabled={verifyingReadiness}
                onClick={() => void handleVerifyReadiness()}
                className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-xs font-semibold text-slate-800 dark:text-slate-200"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${verifyingReadiness ? 'animate-spin' : ''}`} />
                {verifyingReadiness ? 'Verifying…' : 'Re-verify SIL Readiness'}
              </button>
            </div>

            {readiness ? (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5">
                {readiness.checks.map(check => (
                  <div
                    key={check.checkId}
                    className={`rounded-xl border p-3 text-xs space-y-1 ${
                      check.passed
                        ? 'border-emerald-200 dark:border-emerald-900/60 bg-emerald-50/40 dark:bg-emerald-950/20'
                        : check.severity === 'blocking'
                          ? 'border-rose-200 dark:border-rose-900/60 bg-rose-50/50 dark:bg-rose-950/20'
                          : 'border-amber-200 dark:border-amber-900/60 bg-amber-50/50 dark:bg-amber-950/20'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 font-semibold text-slate-900 dark:text-white">
                      <span>{check.title}</span>
                      <span>{check.passed ? 'PASS' : check.severity === 'blocking' ? 'FAIL' : 'WARN'}</span>
                    </div>
                    <p className="text-slate-600 dark:text-slate-400">{check.detail}</p>
                    {!check.passed && check.remediation && (
                      <p className="text-[11px] font-medium text-rose-700 dark:text-rose-300">
                        Fix ({check.responsibleComponent}): {check.remediation}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-xs text-slate-500">
                Click &ldquo;Re-verify SIL Readiness&rdquo; to run a live CFIPRE diagnostic check.
              </p>
            )}
          </div>

          {/* School SIL Audit Trail */}
          {canManageSettings && (
            <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-3">
              <div className="flex items-center gap-2">
                <ClipboardList className="w-4 h-4 text-indigo-600" />
                <h2 className="text-base font-bold text-slate-900 dark:text-white">
                  School SIL Audit Trail
                </h2>
              </div>
              {auditEvents.length === 0 ? (
                <p className="text-xs text-slate-500">No SIL audit events recorded yet.</p>
              ) : (
                <div className="divide-y divide-slate-200 dark:divide-slate-800 text-xs">
                  {auditEvents.slice(0, 15).map(ev => (
                    <div key={ev.eventId} className="py-2.5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1">
                      <div>
                        <span className="font-semibold text-slate-900 dark:text-white">{ev.eventType}</span>
                        <span className="text-slate-500"> — {ev.summary}</span>
                      </div>
                      <div className="text-[11px] text-slate-500 tabular-nums shrink-0">
                        {ev.actorRole} • {new Date(ev.createdAt).toLocaleString()}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
