import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  cfipreAilClient,
  CfipreAilClientError,
  type CfipreAilApprovalDecision,
  type CfipreAilDiagnosticReport,
  type CfipreAilEvaluatedOption,
  type CfipreAilInputMode,
  type CfipreAilSessionState
} from '../services/cfipreAilClient';

export interface CfipreProvisioningAssistantProps {
  readonly authToken?: string | null;
  readonly initialSchoolName?: string;
  readonly onRequireSignIn?: () => void;
}

interface BrowserSpeechRecognitionEvent {
  readonly results: {
    readonly length: number;
    [index: number]: {
      readonly isFinal: boolean;
      readonly 0: { readonly transcript: string };
    };
  };
}

interface BrowserSpeechRecognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: BrowserSpeechRecognitionEvent) => void) | null;
  onerror: ((event: { readonly error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
}

type SpeechRecognitionConstructor = new () => BrowserSpeechRecognition;

const STARTER_PROMPTS = [
  'We need a shared multi-tenant school instance for 450 students with Administration, Teaching, and Accounts & Billing.',
  'Configure a dedicated standalone school server with an isolated database for 1,200 students.',
  'Quote all five suites with a custom school domain billed annually.',
  'Show me a cheaper infrastructure alternative and compare monthly savings.'
];

const SUITE_LABELS: Record<string, string> = {
  administration: 'Administration',
  teaching: 'Teaching',
  assessment: 'Assessment & CBT',
  accounts_billing: 'Accounts & Billing',
  logistics_support: 'Campus Logistics'
};

function formatNgn(amount: number): string {
  const safe = Number.isFinite(amount) ? Math.round(amount) : 0;
  return `₦${safe.toLocaleString('en-NG')}`;
}

function getSpeechRecognitionConstructor(): SpeechRecognitionConstructor | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionConstructor;
    webkitSpeechRecognition?: SpeechRecognitionConstructor;
  };
  return win.SpeechRecognition || win.webkitSpeechRecognition || null;
}

function formatLifecycleLabel(state: CfipreAilSessionState['lifecycleState']): string {
  switch (state) {
    case 'DISCOVERY':
      return 'Discovery';
    case 'RECOMMENDATION_READY':
      return 'Recommendation Ready';
    case 'REVISION_REQUESTED':
      return 'Revision Requested';
    case 'AWAITING_CUSTOMER_APPROVAL':
      return 'Awaiting Customer Approval';
    case 'CUSTOMER_APPROVED':
      return 'Customer Approved';
    case 'AWAITING_INTERNAL_HUMAN_APPROVAL':
      return 'Awaiting Internal Human Approval';
    case 'PROVISIONING_IN_PROGRESS':
      return 'Provisioning In Progress';
    case 'ACTIVATED':
      return 'Verified & Activated';
    case 'PROVISIONING_FAILED':
      return 'Provisioning Failed';
    case 'VERIFICATION_FAILED':
      return 'Verification Failed';
    case 'DECLINED':
      return 'Declined';
  }
}

export const CfipreProvisioningAssistant: React.FC<CfipreProvisioningAssistantProps> = ({
  authToken,
  initialSchoolName,
  onRequireSignIn
}) => {
  const [session, setSession] = useState<CfipreAilSessionState | null>(null);
  const [initializing, setInitializing] = useState(false);
  const [authRequired, setAuthRequired] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [securityNotice, setSecurityNotice] = useState<string | null>(null);

  const [draftInput, setDraftInput] = useState('');
  const [pendingInputMode, setPendingInputMode] = useState<CfipreAilInputMode>('text');
  const [sendingMessage, setSendingMessage] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [diagnosis, setDiagnosis] = useState<CfipreAilDiagnosticReport | null>(null);

  // Voice capture & optional text-to-speech controls
  const [voiceSupported, setVoiceSupported] = useState(false);
  const [isListening, setIsListening] = useState(false);
  const [voiceNotice, setVoiceNotice] = useState<string | null>(null);
  const [speakReplies, setSpeakReplies] = useState(false);
  const recognitionRef = useRef<BrowserSpeechRecognition | null>(null);
  const transcriptEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setVoiceSupported(Boolean(getSpeechRecognitionConstructor()));
    return () => {
      try {
        recognitionRef.current?.stop();
      } catch {
        // Ignore teardown stop error
      }
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
    };
  }, []);

  const syncLatestDiagnosis = useCallback((nextSession: CfipreAilSessionState) => {
    const latest =
      nextSession.diagnostics.length > 0
        ? nextSession.diagnostics[nextSession.diagnostics.length - 1]
        : null;
    setDiagnosis(latest);
  }, []);

  const startSession = useCallback(async () => {
    setInitializing(true);
    setErrorMessage(null);
    setAuthRequired(false);
    try {
      const created = await cfipreAilClient.createSession(
        { schoolName: initialSchoolName || undefined },
        authToken
      );
      setSession(created);
      syncLatestDiagnosis(created);
    } catch (err) {
      if (err instanceof CfipreAilClientError && err.status === 401) {
        setAuthRequired(true);
      } else {
        setErrorMessage(err instanceof Error ? err.message : 'Unable to start AI provisioning session.');
      }
    } finally {
      setInitializing(false);
    }
  }, [authToken, initialSchoolName, syncLatestDiagnosis]);

  useEffect(() => {
    void startSession();
  }, [startSession]);

  useEffect(() => {
    transcriptEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [session?.conversation.length]);

  const speakAssistantReply = useCallback(
    (text: string) => {
      if (!speakReplies || typeof window === 'undefined' || !('speechSynthesis' in window)) return;
      try {
        window.speechSynthesis.cancel();
        const utterance = new SpeechSynthesisUtterance(text);
        utterance.rate = 1.0;
        window.speechSynthesis.speak(utterance);
      } catch {
        // Speech synthesis is optional enhancement only
      }
    },
    [speakReplies]
  );

  const toggleVoiceCapture = () => {
    setVoiceNotice(null);
    const Ctor = getSpeechRecognitionConstructor();
    if (!Ctor) {
      setVoiceNotice('Voice input requires a browser supporting the Web Speech API. Use text input below.');
      return;
    }

    if (isListening) {
      try {
        recognitionRef.current?.stop();
      } catch {
        // Ignore stop failure
      }
      setIsListening(false);
      return;
    }

    try {
      const recognition = new Ctor();
      recognition.lang = 'en-US';
      recognition.continuous = false;
      recognition.interimResults = true;
      recognition.onresult = event => {
        let combined = '';
        for (let i = 0; i < event.results.length; i += 1) {
          combined += event.results[i][0].transcript;
        }
        setDraftInput(combined.trim());
        setPendingInputMode('voice');
      };
      recognition.onerror = event => {
        setVoiceNotice(`Voice capture stopped (${event.error}). You may edit the transcript or type directly.`);
        setIsListening(false);
      };
      recognition.onend = () => {
        setIsListening(false);
      };
      recognitionRef.current = recognition;
      setIsListening(true);
      recognition.start();
    } catch {
      setVoiceNotice('Unable to activate microphone capture in this browser environment.');
      setIsListening(false);
    }
  };

  const handleSendMessage = async (overrideMessage?: string, overrideMode?: CfipreAilInputMode) => {
    if (!session) return;
    const messageText = (overrideMessage ?? draftInput).trim();
    if (!messageText) return;
    const mode: CfipreAilInputMode = overrideMode ?? pendingInputMode;

    setSendingMessage(true);
    setErrorMessage(null);
    setSecurityNotice(null);
    try {
      const res = await cfipreAilClient.sendMessage(
        session.sessionId,
        { message: messageText, inputMode: mode },
        authToken
      );
      setSession(res.session);
      syncLatestDiagnosis(res.session);
      setDraftInput('');
      setPendingInputMode('text');

      if (res.blockedBySecurityPolicy) {
        setSecurityNotice(
          'Your message was blocked by Curriculum Server governance controls. No configuration or approval state was modified.'
        );
      } else if (res.voiceApprovalBlocked) {
        setSecurityNotice(
          'Spoken approval is disabled by policy. Please review the OPEX summary and use the explicit Approve and Proceed button.'
        );
      } else if (res.approvalInvalidated) {
        setSecurityNotice(
          'Configuration or pricing changed since your prior approval. Your previous approval was invalidated and fresh confirmation is required.'
        );
      }

      const lastAssistant = [...res.session.conversation]
        .reverse()
        .find(turn => turn.role === 'assistant');
      if (lastAssistant) {
        speakAssistantReply(lastAssistant.voiceSpokenSummary || lastAssistant.content);
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to process message.');
    } finally {
      setSendingMessage(false);
    }
  };

  const handleSelectOption = async (optionId: string) => {
    if (!session) return;
    setActionBusy(true);
    setErrorMessage(null);
    setSecurityNotice(null);
    try {
      const res = await cfipreAilClient.selectOption(session.sessionId, optionId, authToken);
      setSession(res.session);
      syncLatestDiagnosis(res.session);
      if (res.approvalInvalidated) {
        setSecurityNotice(
          'Option changed after previous billing approval. Please review the updated OPEX quote and confirm again.'
        );
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to select infrastructure option.');
    } finally {
      setActionBusy(false);
    }
  };

  const handleApprovalDecision = async (decision: CfipreAilApprovalDecision) => {
    if (!session || !session.activeSnapshotHash) return;
    setActionBusy(true);
    setErrorMessage(null);
    setSecurityNotice(null);
    try {
      const updated = await cfipreAilClient.recordApproval(
        session.sessionId,
        {
          decision,
          expectedSnapshotHash: session.activeSnapshotHash
        },
        authToken
      );
      setSession(updated);
      syncLatestDiagnosis(updated);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to record approval decision.');
    } finally {
      setActionBusy(false);
    }
  };

  const handleSubmitProvisioning = async () => {
    if (!session) return;
    setActionBusy(true);
    setErrorMessage(null);
    try {
      const updated = await cfipreAilClient.submitProvisioning(session.sessionId, authToken);
      setSession(updated);
      syncLatestDiagnosis(updated);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to initiate provisioning.');
    } finally {
      setActionBusy(false);
    }
  };

  const handleRefreshStatus = async () => {
    if (!session) return;
    setActionBusy(true);
    setErrorMessage(null);
    try {
      const latest = await cfipreAilClient.getSession(session.sessionId, authToken);
      setSession(latest);
      syncLatestDiagnosis(latest);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to refresh provisioning status.');
    } finally {
      setActionBusy(false);
    }
  };

  const handleDiagnose = async () => {
    if (!session) return;
    setActionBusy(true);
    setErrorMessage(null);
    try {
      const report = await cfipreAilClient.diagnose(session.sessionId, authToken);
      setDiagnosis(report);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to run failure diagnostics.');
    } finally {
      setActionBusy(false);
    }
  };

  const selectedOption: CfipreAilEvaluatedOption | null =
    session?.evaluatedOptions.find(opt => opt.optionId === session.selectedOptionId) ??
    session?.evaluatedOptions[0] ??
    null;

  const selectedMonthly =
    selectedOption?.financialBreakdown.customerBillableCharges.recurringTotalMonthlyNgn ?? 0;

  const approvalIsActiveForCurrentSnapshot = Boolean(
    session &&
      session.activeSnapshotHash &&
      session.customerApproval.status === 'approved' &&
      session.customerApproval.decision === 'APPROVE_AND_PROCEED' &&
      session.customerApproval.snapshotHash === session.activeSnapshotHash
  );

  const canApproveSelectedOption = Boolean(
    session &&
      session.activeSnapshotHash &&
      selectedOption &&
      selectedOption.available &&
      selectedOption.entitled &&
      selectedOption.readinessProvisionable &&
      selectedOption.financialBreakdown.pricingAvailable &&
      !approvalIsActiveForCurrentSnapshot &&
      session.lifecycleState !== 'ACTIVATED'
  );

  const hasExecutionOrFailure = Boolean(
    session &&
      (session.execution.cfipreRequestId ||
        session.lifecycleState === 'AWAITING_INTERNAL_HUMAN_APPROVAL' ||
        session.lifecycleState === 'PROVISIONING_FAILED' ||
        session.lifecycleState === 'VERIFICATION_FAILED' ||
        session.lifecycleState === 'ACTIVATED' ||
        diagnosis)
  );

  if (authRequired) {
    return (
      <div className="rounded-xl border border-slate-800 bg-slate-950/80 p-6 space-y-4">
        <div className="space-y-1">
          <p className="text-xs font-semibold uppercase tracking-wider text-purple-300">
            Central IAM Authentication Required
          </p>
          <h3 className="text-lg font-semibold text-white">
            Sign in to use the AI Provisioning Advisor
          </h3>
          <p className="text-sm text-slate-400">
            Provisioning intelligence sessions are strictly tenant-isolated and bound to your verified
            Curriculum Server account. Sign in or create an institutional customer account to discuss
            infrastructure options, calculate authoritative OPEX, and approve provisioning.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {onRequireSignIn && (
            <button
              type="button"
              onClick={onRequireSignIn}
              className="whitespace-nowrap rounded-lg bg-purple-600 px-4 py-2 text-sm font-semibold text-white hover:bg-purple-500"
            >
              Open Customer Sign-In
            </button>
          )}
          <button
            type="button"
            onClick={() => void startSession()}
            className="whitespace-nowrap rounded-lg border border-slate-700 bg-slate-900 px-4 py-2 text-sm font-medium text-slate-200 hover:bg-slate-800"
          >
            Retry Session
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800 bg-slate-950/70 px-4 py-3">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wider text-purple-300">
            CFIPRE Provisioning Intelligence Layer
          </p>
          <p className="text-xs text-slate-400 mt-0.5">
            Conversational requirement discovery backed by CFIPRE readiness validation and authoritative Commercial Platform pricing.
          </p>
        </div>
        <div className="flex items-center gap-3 text-xs">
          {session && (
            <span className="font-mono text-slate-300">
              State: <strong className="text-white">{formatLifecycleLabel(session.lifecycleState)}</strong>
            </span>
          )}
          <button
            type="button"
            onClick={() => setSpeakReplies(prev => !prev)}
            className={`whitespace-nowrap rounded-lg border px-2.5 py-1.5 text-xs font-medium ${
              speakReplies
                ? 'border-purple-500 bg-purple-950/70 text-purple-200'
                : 'border-slate-700 bg-slate-900 text-slate-300 hover:bg-slate-800'
            }`}
          >
            {speakReplies ? 'Spoken Replies: On' : 'Spoken Replies: Off'}
          </button>
        </div>
      </div>

      {errorMessage && (
        <div
          role="alert"
          className="rounded-lg border border-rose-800 bg-rose-950/50 px-4 py-2.5 text-xs text-rose-200"
        >
          {errorMessage}
        </div>
      )}

      {securityNotice && (
        <div
          role="status"
          className="rounded-lg border border-amber-800 bg-amber-950/50 px-4 py-2.5 text-xs text-amber-200"
        >
          {securityNotice}
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-12">
        {/* Left column: Text + Voice Conversation Workspace */}
        <div className="lg:col-span-6 flex flex-col rounded-xl border border-slate-800 bg-slate-950/70 overflow-hidden">
          <div className="border-b border-slate-800 px-4 py-3 flex items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-white">Provisioning Conversation</h3>
            <span className="text-[11px] text-slate-400">Text &amp; Voice Discovery</span>
          </div>

          <div className="flex-1 max-h-[380px] overflow-y-auto p-4 space-y-3">
            {initializing && !session && (
              <p className="text-xs text-slate-400">Initializing tenant-isolated provisioning session…</p>
            )}

            {session?.conversation.map(turn => (
              <div
                key={turn.turnId}
                className={`rounded-lg border px-3.5 py-2.5 text-xs leading-relaxed ${
                  turn.role === 'customer'
                    ? 'ml-6 border-purple-800/70 bg-purple-950/40 text-slate-100'
                    : turn.securityEventCode
                      ? 'mr-4 border-amber-800/80 bg-amber-950/40 text-amber-100'
                      : 'mr-4 border-slate-800 bg-slate-900/90 text-slate-200'
                }`}
              >
                <div className="mb-1 flex items-center justify-between text-[10px] uppercase tracking-wider text-slate-400">
                  <span>
                    {turn.role === 'customer'
                      ? `You (${turn.inputMode === 'voice' ? 'Voice' : 'Text'})`
                      : 'CFIPRE Provisioning Advisor'}
                  </span>
                  <span className="font-mono tabular-nums">
                    {new Date(turn.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                  </span>
                </div>
                <p className="whitespace-pre-line">{turn.content}</p>
                {turn.clarifyingQuestions && turn.clarifyingQuestions.length > 0 && (
                  <ul className="mt-2 pt-2 border-t border-slate-800 space-y-1 text-[11px] text-slate-300">
                    {turn.clarifyingQuestions.map((question, idx) => (
                      <li key={`q-${idx}`}>• {question}</li>
                    ))}
                  </ul>
                )}
              </div>
            ))}
            <div ref={transcriptEndRef} />
          </div>

          {/* Starter prompts */}
          <div className="border-t border-slate-800/80 bg-slate-900/40 px-4 py-2.5 space-y-1.5">
            <p className="text-[11px] font-medium text-slate-400">Suggested prompts</p>
            <div className="flex flex-wrap gap-1.5">
              {STARTER_PROMPTS.map(prompt => (
                <button
                  key={prompt}
                  type="button"
                  disabled={!session || sendingMessage}
                  onClick={() => void handleSendMessage(prompt, 'text')}
                  className="rounded-md border border-slate-800 bg-slate-950 px-2.5 py-1 text-left text-[11px] text-slate-300 hover:border-slate-700 hover:text-white disabled:opacity-50"
                >
                  {prompt}
                </button>
              ))}
            </div>
          </div>

          {/* Text & Voice Composer */}
          <form
            onSubmit={event => {
              event.preventDefault();
              void handleSendMessage();
            }}
            className="border-t border-slate-800 p-3.5 space-y-2.5 bg-slate-950"
          >
            {voiceNotice && <p className="text-[11px] text-amber-300">{voiceNotice}</p>}
            <div className="flex items-start gap-2">
              <textarea
                rows={2}
                value={draftInput}
                onChange={event => {
                  setDraftInput(event.target.value);
                  if (pendingInputMode === 'voice' && !event.target.value) {
                    setPendingInputMode('text');
                  }
                }}
                placeholder="Describe student count, suites, dedicated vs shared hosting, or budget goals…"
                className="flex-1 resize-none rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-white placeholder-slate-500 focus:border-purple-500 focus:outline-none"
                disabled={!session || sendingMessage}
              />
              <div className="flex flex-col gap-1.5">
                <button
                  type="button"
                  onClick={toggleVoiceCapture}
                  disabled={!session || sendingMessage}
                  aria-label={isListening ? 'Stop voice capture' : 'Start voice capture'}
                  className={`whitespace-nowrap rounded-lg border px-3 py-1.5 text-xs font-medium ${
                    isListening
                      ? 'border-rose-600 bg-rose-950 text-rose-200'
                      : 'border-slate-700 bg-slate-900 text-slate-200 hover:bg-slate-800'
                  } disabled:opacity-50`}
                >
                  {isListening ? 'Stop Mic' : voiceSupported ? 'Voice Input' : 'Voice (N/A)'}
                </button>
                <button
                  type="submit"
                  disabled={!session || sendingMessage || !draftInput.trim()}
                  className="whitespace-nowrap rounded-lg bg-purple-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-purple-500 disabled:opacity-50"
                >
                  {sendingMessage ? 'Analyzing…' : pendingInputMode === 'voice' ? 'Send Voice' : 'Send'}
                </button>
              </div>
            </div>
            <p className="text-[11px] text-slate-400">
              Voice captures requirements and questions only. Billing approval and provisioning require explicit button confirmation.
            </p>
          </form>
        </div>

        {/* Right column: Configuration Summary, Options, Authoritative OPEX, Approval & Status */}
        <div className="lg:col-span-6 space-y-4">
          {/* 1. Extracted Requirements Summary */}
          {session && (
            <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-white">School Configuration Summary</h3>
                {session.activeSnapshotHash && (
                  <span className="font-mono text-[11px] text-slate-400">
                    Snapshot {session.activeSnapshotHash.slice(0, 10)}
                  </span>
                )}
              </div>
              <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs">
                <div>
                  <dt className="text-slate-400">School</dt>
                  <dd className="font-medium text-slate-100">
                    {session.requirements.schoolName || 'Pending school name'}
                  </dd>
                </div>
                <div>
                  <dt className="text-slate-400">Students</dt>
                  <dd className="font-medium tabular-nums text-slate-100">
                    {session.requirements.expectedStudents !== null
                      ? session.requirements.expectedStudents.toLocaleString('en-NG')
                      : 'Default tier (200)'}
                  </dd>
                </div>
                <div>
                  <dt className="text-slate-400">Suites</dt>
                  <dd className="font-medium text-slate-100">
                    {session.requirements.selectedSuites.length > 0
                      ? session.requirements.selectedSuites.map(s => SUITE_LABELS[s] || s).join(', ')
                      : 'Administration (default)'}
                  </dd>
                </div>
                <div>
                  <dt className="text-slate-400">Region &amp; Schedule</dt>
                  <dd className="font-medium text-slate-100">
                    {session.requirements.region} · {session.requirements.subscriptionSchedule.replace(/_/g, ' ')}
                  </dd>
                </div>
              </dl>

              {selectedOption?.infrastructureSpecs && (
                <div className="pt-2.5 border-t border-slate-800/80 space-y-2 text-[11px]">
                  <p className="font-semibold text-slate-200">Provisioning Plan &amp; Resource Allocation</p>
                  <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1.5">
                    <div>
                      <dt className="text-slate-400">Compute &amp; Scaling</dt>
                      <dd className="text-slate-200">
                        {selectedOption.infrastructureSpecs.computeAllocation} ({selectedOption.infrastructureSpecs.scalingBounds})
                      </dd>
                    </div>
                    <div>
                      <dt className="text-slate-400">Database Topology</dt>
                      <dd className="text-slate-200">{selectedOption.infrastructureSpecs.databaseTopology}</dd>
                    </div>
                    <div>
                      <dt className="text-slate-400">Storage Isolation</dt>
                      <dd className="text-slate-200">{selectedOption.infrastructureSpecs.storageAllocation}</dd>
                    </div>
                    <div>
                      <dt className="text-slate-400">Upgrade Path</dt>
                      <dd className="text-slate-200">{selectedOption.upgradePath}</dd>
                    </div>
                  </dl>
                  <p className="text-slate-400">
                    <span className="text-slate-300 font-medium">Isolation:</span> {selectedOption.securityIsolationSummary}
                  </p>
                  {selectedOption.resolvedFeatures && selectedOption.resolvedFeatures.length > 0 && (
                    <p className="text-slate-400">
                      <span className="text-slate-300 font-medium">Resolved Canonical Features ({selectedOption.resolvedFeatures.length}):</span>{' '}
                      {selectedOption.resolvedFeatures.map(f => f.replace(/_/g, ' ')).join(', ')}
                    </p>
                  )}
                  {selectedOption.autoAddedDependencies && selectedOption.autoAddedDependencies.length > 0 && (
                    <p className="text-sky-300">
                      <span className="font-medium">Auto-Added Dependencies:</span>{' '}
                      {selectedOption.autoAddedDependencies.map(f => f.replace(/_/g, ' ')).join(', ')}
                    </p>
                  )}
                </div>
              )}
            </div>
          )}

          {/* 2. Infrastructure Options Comparison */}
          {session && session.evaluatedOptions.length > 0 && (
            <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-4 space-y-2.5">
              <h3 className="text-sm font-semibold text-white">Infrastructure Options</h3>
              <div className="space-y-2">
                {session.evaluatedOptions.map(option => {
                  const isSelected = option.optionId === selectedOption?.optionId;
                  const monthlyNgn = option.financialBreakdown.customerBillableCharges.recurringTotalMonthlyNgn;
                  const monthlySavings =
                    !isSelected &&
                    option.financialBreakdown.pricingAvailable &&
                    selectedOption?.financialBreakdown.pricingAvailable &&
                    selectedMonthly > monthlyNgn
                      ? selectedMonthly - monthlyNgn
                      : 0;

                  return (
                    <button
                      key={option.optionId}
                      type="button"
                      disabled={actionBusy}
                      onClick={() => void handleSelectOption(option.optionId)}
                      className={`w-full text-left rounded-lg border p-3 transition-colors ${
                        isSelected
                          ? 'border-purple-500 bg-purple-950/30'
                          : 'border-slate-800 bg-slate-900/60 hover:border-slate-700'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div>
                          <p className="text-xs font-semibold text-white">
                            {option.label}
                            {option.recommended && (
                              <span className="ml-2 text-[10px] font-semibold uppercase tracking-wider text-emerald-400">
                                Recommended
                              </span>
                            )}
                            {option.cheaperAlternative && (
                              <span className="ml-2 text-[10px] font-semibold uppercase tracking-wider text-sky-300">
                                Lower Cost
                              </span>
                            )}
                          </p>
                          <p className="mt-0.5 text-[11px] text-slate-400">
                            {option.requiresInternalHumanApproval
                              ? 'Requires separate internal human / PIAM approval after customer billing approval'
                              : 'Eligible for authorized automated shared-instance provisioning after customer approval'}
                          </p>
                          <p className="mt-1 text-[11px] text-slate-400">{option.capacitySummary}</p>
                        </div>
                        <div className="text-right shrink-0">
                          <p className="text-xs font-semibold tabular-nums text-white">
                            {option.financialBreakdown.pricingAvailable
                              ? `${formatNgn(monthlyNgn)}/mo`
                              : 'Pricing Unavailable'}
                          </p>
                          <p className="text-[11px] tabular-nums text-slate-400">
                            {option.financialBreakdown.pricingAvailable
                              ? `Setup ${formatNgn(option.financialBreakdown.customerBillableCharges.oneTimeSetupChargesNgn)}`
                              : 'Fail-closed'}
                          </p>
                        </div>
                      </div>

                      {monthlySavings > 0 && (
                        <p className="mt-2 text-[11px] text-emerald-300 tabular-nums">
                          Saves {formatNgn(monthlySavings)}/month ({formatNgn(monthlySavings * 12)}/year) vs. currently selected option.
                        </p>
                      )}

                      {(!option.available || !option.entitled || !option.readinessProvisionable) && (
                        <div className="mt-2 space-y-1 text-[11px] text-rose-300">
                          {!option.available && option.availabilityReason && (
                            <p>Unavailable: {option.availabilityReason}</p>
                          )}
                          {option.entitlementViolations.map((reason, idx) => (
                            <p key={`ent-${idx}`}>Entitlement: {reason}</p>
                          ))}
                          {option.readinessBlockers.map((reason, idx) => (
                            <p key={`cfipre-${idx}`}>CFIPRE Readiness: {reason}</p>
                          ))}
                        </div>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* 3. Authoritative OPEX & Billing Breakdown + Explicit Approval Controls */}
          {session && selectedOption && (
            <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-white">Authoritative OPEX &amp; Billing Summary</h3>
                <span className="font-mono text-[11px] text-slate-400">
                  {selectedOption.financialBreakdown.priceBookVersionCode || 'Price Book'}
                </span>
              </div>

              {selectedOption.financialBreakdown.pricingAvailable ? (
                <dl className="space-y-1.5 text-xs">
                  <div className="flex justify-between gap-2">
                    <dt className="text-slate-400">Subscription Software (Monthly Equivalent)</dt>
                    <dd className="tabular-nums text-slate-200">
                      {formatNgn(selectedOption.financialBreakdown.subscriptionRevenue.netMonthlyEquivalentNgn)}
                    </dd>
                  </div>
                  {selectedOption.financialBreakdown.subscriptionRevenue.multiSuiteDiscountNgn > 0 && (
                    <div className="flex justify-between gap-2">
                      <dt className="text-emerald-400">Multi-Suite Discount (Annualized)</dt>
                      <dd className="tabular-nums text-emerald-300">
                        -{formatNgn(selectedOption.financialBreakdown.subscriptionRevenue.multiSuiteDiscountNgn)}
                      </dd>
                    </div>
                  )}
                  <div className="flex justify-between gap-2">
                    <dt className="text-slate-400">Customer Infrastructure Hosting (Monthly)</dt>
                    <dd className="tabular-nums text-slate-200">
                      {formatNgn(selectedOption.financialBreakdown.customerBillableCharges.recurringInfrastructureMonthlyNgn)}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-slate-400">Est. Underlying Provider Infra OPEX (Monthly)</dt>
                    <dd className="tabular-nums text-slate-300">
                      {formatNgn(selectedOption.financialBreakdown.underlyingInfrastructureExpenditure.estimatedProviderCostMonthlyNgn)}
                    </dd>
                  </div>
                  {selectedOption.financialBreakdown.underlyingInfrastructureExpenditure.components.length > 0 && (
                    <div className="rounded-lg border border-slate-800/80 bg-slate-900/50 px-2.5 py-2 space-y-1 text-[11px]">
                      <p className="font-medium text-slate-300">Underlying Provider Cost Breakdown (Monthly)</p>
                      {selectedOption.financialBreakdown.underlyingInfrastructureExpenditure.components.map((comp, idx) => (
                        <div key={`${comp.serviceId}-${idx}`} className="flex justify-between gap-2 text-slate-400">
                          <span>
                            {comp.description} <span className="uppercase text-[10px] text-slate-500">({comp.category.replace(/_/g, ' ')})</span>
                          </span>
                          <span className="tabular-nums text-slate-300">{formatNgn(comp.monthlyProviderCostNgn)}</span>
                        </div>
                      ))}
                    </div>
                  )}
                  <div className="flex justify-between gap-2">
                    <dt className="text-slate-400">Customer Monthly Recurring OPEX (Ex-VAT)</dt>
                    <dd className="tabular-nums text-slate-200">
                      {formatNgn(selectedOption.financialBreakdown.customerBillableCharges.recurringTotalMonthlyNgn)}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-slate-400">Annualized Recurring OPEX (Ex-VAT)</dt>
                    <dd className="tabular-nums text-slate-200">
                      {formatNgn(selectedOption.financialBreakdown.customerBillableCharges.recurringAnnualizedNgn)}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-slate-400">One-Time Setup &amp; Onboarding</dt>
                    <dd className="tabular-nums text-slate-200">
                      {formatNgn(selectedOption.financialBreakdown.customerBillableCharges.oneTimeSetupChargesNgn)}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-slate-400">
                      VAT ({selectedOption.financialBreakdown.customerBillableCharges.vatRatePercent}%)
                    </dt>
                    <dd className="tabular-nums text-slate-200">
                      {formatNgn(selectedOption.financialBreakdown.customerBillableCharges.vatAmountNgn)}
                    </dd>
                  </div>
                  <div className="mt-2 pt-2 border-t border-slate-800 flex justify-between gap-2 font-semibold">
                    <dt className="text-white">Initial Payable Gross Total</dt>
                    <dd className="tabular-nums text-white">
                      {formatNgn(selectedOption.financialBreakdown.customerBillableCharges.initialPayableGrossTotalNgn)}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-2 text-[11px]">
                    <dt className="text-slate-400">Projected Annualized Gross OPEX (Incl. VAT)</dt>
                    <dd className="tabular-nums text-slate-300">
                      {formatNgn(selectedOption.financialBreakdown.customerBillableCharges.annualizedGrossTotalNgn)}
                    </dd>
                  </div>
                  {selectedOption.financialBreakdown.billingFrequency && (
                    <div className="pt-1.5 border-t border-slate-800/70 space-y-1 text-[11px] text-slate-400">
                      <p>
                        <span className="text-slate-300 font-medium">Billing Frequency:</span>{' '}
                        {selectedOption.financialBreakdown.billingFrequency}
                      </p>
                      {selectedOption.financialBreakdown.paymentConditions && (
                        <p>{selectedOption.financialBreakdown.paymentConditions}</p>
                      )}
                    </div>
                  )}
                </dl>
              ) : (
                <p className="text-xs text-rose-300">
                  {selectedOption.financialBreakdown.pricingUnavailableReason ||
                    'Authoritative pricing is incomplete. Billing approval is blocked.'}
                </p>
              )}

              {/* Explicit Approval Actions */}
              <div className="pt-2 border-t border-slate-800 space-y-2.5">
                {session.customerApproval.status === 'invalidated_by_change' && (
                  <p className="text-[11px] text-amber-300">
                    Prior approval was invalidated due to configuration or pricing changes. Fresh confirmation is required.
                  </p>
                )}

                {approvalIsActiveForCurrentSnapshot ? (
                  <div className="space-y-2">
                    <p className="text-xs text-emerald-300">
                      Customer billing approval recorded for snapshot{' '}
                      <span className="font-mono">{session.activeSnapshotHash?.slice(0, 10)}</span>.
                    </p>
                    {session.lifecycleState === 'CUSTOMER_APPROVED' && (
                      <button
                        type="button"
                        disabled={actionBusy}
                        onClick={() => void handleSubmitProvisioning()}
                        className="w-full whitespace-nowrap rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                      >
                        {selectedOption.requiresInternalHumanApproval
                          ? 'Submit for Internal Human Approval'
                          : 'Initiate CFIPRE Provisioning'}
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={actionBusy || !canApproveSelectedOption}
                      onClick={() => void handleApprovalDecision('APPROVE_AND_PROCEED')}
                      className="whitespace-nowrap rounded-lg bg-purple-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-purple-500 disabled:opacity-45"
                    >
                      Approve and Proceed
                    </button>
                    <button
                      type="button"
                      disabled={actionBusy}
                      onClick={() => void handleApprovalDecision('REQUEST_CONFIGURATION_CHANGES')}
                      className="whitespace-nowrap rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-50"
                    >
                      Request Configuration Changes
                    </button>
                    <button
                      type="button"
                      disabled={actionBusy}
                      onClick={() => void handleApprovalDecision('DECLINE')}
                      className="whitespace-nowrap rounded-lg border border-rose-800/80 bg-rose-950/40 px-3 py-2 text-xs font-medium text-rose-200 hover:bg-rose-950 disabled:opacity-50"
                    >
                      Decline
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* 4. Provisioning Status, Dual-Approval Gate, Onboarding & Failure Diagnostics */}
          {session && hasExecutionOrFailure && (
            <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-white">Provisioning &amp; Verification Status</h3>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={actionBusy}
                    onClick={() => void handleRefreshStatus()}
                    className="whitespace-nowrap rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-800"
                  >
                    Refresh Status
                  </button>
                  {(session.lifecycleState === 'PROVISIONING_FAILED' ||
                    session.lifecycleState === 'VERIFICATION_FAILED' ||
                    session.lifecycleState === 'AWAITING_INTERNAL_HUMAN_APPROVAL') && (
                    <button
                      type="button"
                      disabled={actionBusy}
                      onClick={() => void handleDiagnose()}
                      className="whitespace-nowrap rounded-md border border-amber-700 bg-amber-950/50 px-2.5 py-1 text-[11px] font-medium text-amber-200 hover:bg-amber-900/50"
                    >
                      Diagnose Status
                    </button>
                  )}
                </div>
              </div>

              <dl className="grid grid-cols-2 gap-2 text-xs">
                <div>
                  <dt className="text-slate-400">Lifecycle State</dt>
                  <dd className="font-medium text-slate-100">{formatLifecycleLabel(session.lifecycleState)}</dd>
                </div>
                <div>
                  <dt className="text-slate-400">Activated</dt>
                  <dd className="font-medium text-slate-100">
                    {session.execution.activated ? 'Yes (Verified)' : 'No'}
                  </dd>
                </div>
                {session.execution.contract?.contractId && (
                  <div className="col-span-2">
                    <dt className="text-slate-400">CFIPRE Contract</dt>
                    <dd className="font-mono text-[11px] text-slate-200">
                      {session.execution.contract.contractId}
                    </dd>
                  </div>
                )}
                {session.internalApproval.required && (
                  <div className="col-span-2">
                    <dt className="text-slate-400">Internal Human / PIAM Approval</dt>
                    <dd className="font-medium text-amber-300">
                      {session.internalApproval.status}
                      {session.internalApproval.piamApprovalId
                        ? ` (${session.internalApproval.piamApprovalId})`
                        : ''}
                    </dd>
                  </div>
                )}
              </dl>

              {session.execution.run && session.execution.run.blockers.length > 0 && (
                <div className="space-y-1 text-xs text-rose-300">
                  {session.execution.run.blockers.map((reason, idx) => (
                    <p key={`block-${idx}`}>Blocked: {reason}</p>
                  ))}
                </div>
              )}

              {session.execution.activated && session.execution.firstAdminOnboardingGuidance.length > 0 && (
                <div className="pt-2 border-t border-slate-800 space-y-1.5">
                  <p className="text-xs font-semibold text-emerald-300">First-Admin Onboarding Guidance</p>
                  <ol className="list-decimal list-inside space-y-1 text-xs text-slate-300">
                    {session.execution.firstAdminOnboardingGuidance.map((stepText, idx) => (
                      <li key={`guide-${idx}`}>{stepText}</li>
                    ))}
                  </ol>
                </div>
              )}

              {diagnosis && (
                <div className="pt-2 border-t border-slate-800 space-y-2 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="font-semibold text-amber-300">
                      Diagnostic Recommendation (Read-Only · No Automatic Mutation)
                    </p>
                    {diagnosis.failureNature && (
                      <span className="font-mono text-[10px] uppercase tracking-wider text-slate-300">
                        {diagnosis.failureNature === 'temporary_transient'
                          ? 'Temporary / Transient Failure'
                          : diagnosis.failureNature === 'governance_pending'
                            ? 'Governance Hold'
                            : 'Configuration / Policy Error'}
                      </span>
                    )}
                  </div>
                  {diagnosis.affectedStages && diagnosis.affectedStages.length > 0 && (
                    <p className="text-[11px] text-slate-400">
                      <span className="text-slate-300 font-medium">Affected Stages:</span>{' '}
                      {diagnosis.affectedStages.join(' → ')}
                    </p>
                  )}
                  <p className="text-slate-200">{diagnosis.plainLanguageSummary}</p>
                  <ul className="list-disc list-inside space-y-1 text-slate-300">
                    {diagnosis.correctiveRecommendations.map(rec => (
                      <li key={rec.recommendationId}>
                        <strong className="text-slate-100">{rec.title}:</strong> {rec.description}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
