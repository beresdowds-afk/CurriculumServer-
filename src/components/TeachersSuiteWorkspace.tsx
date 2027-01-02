import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  ClipboardList,
  Clock,
  Download,
  FileText,
  GraduationCap,
  KeyRound,
  Layers,
  LogOut,
  MessageSquare,
  Mic,
  MicOff,
  Plus,
  RefreshCw,
  Send,
  ShieldCheck,
  Sparkles,
  UserCheck,
  XCircle
} from 'lucide-react';
import {
  createEnglishVoiceInputController,
  parseEnglishCurriculumInstruction,
  type EnglishVoiceInputController,
  type VoiceInputStatus
} from '../utils/englishVoiceInput';
import { getTrcnSubmissionNotice, TrcnStatusCard } from './TrcnStatusCard';
import type {
  CmagEcdDeliveryFormat,
  CmagEcdDistributionRecord,
  CmagEcdPreviewResponse,
  CmagEcdRecipientScope
} from '../../packages/shared-types/src/apiContracts';
import type {
  CurriculumGroundedContext,
  F16LectureNoteRecord,
  F17TeachingGuideRecord,
  F18StudentPublicationRecord,
  TeacherPersonalLessonNoteRecord,
  TeacherSuiteBillingCycle,
  TeacherSuiteDocumentRecord,
  TeacherSuitePriceBookPlan,
  TeacherSuiteSessionRecord
} from '../../packages/shared-types/src/teachersSuite';
import {
  getStoredSessionToken,
  teachersSuiteClient,
  type TeachersSuiteWorkspaceBootstrap
} from '../services/teachersSuiteClient';
import { OfflineIndicator } from './OfflineIndicator';
import { PWAInstallButton } from './PWAInstallButton';
import { TeacherPayslipsPanel } from './TeacherPayslipsPanel';
import { LegalAndPrivacyPortalPanel } from './LegalAndPrivacyPortalPanel';

type WorkspaceSection = 'overview' | 'lesson_notes' | 'f16' | 'f17' | 'library_f18' | 'payslips' | 'legal_privacy' | 'account';

interface TeachersSuiteWorkspaceProps {
  initialBootstrap?: TeachersSuiteWorkspaceBootstrap | null;
  onExitToPlatform?: () => void;
  onSignedOut?: () => void;
}

export const TeachersSuiteWorkspace: React.FC<TeachersSuiteWorkspaceProps> = ({
  initialBootstrap = null,
  onExitToPlatform,
  onSignedOut
}) => {
  const [plans, setPlans] = useState<TeacherSuitePriceBookPlan[]>([]);
  const [bootstrap, setBootstrap] = useState<TeachersSuiteWorkspaceBootstrap | null>(initialBootstrap);
  const [unsubscribedAuth, setUnsubscribedAuth] = useState<{
    email: string;
    fullName: string;
    csuid: string;
  } | null>(null);

  const [authMode, setAuthMode] = useState<'login' | 'register'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [fullName, setFullName] = useState('');
  const [selectedCycle, setSelectedCycle] = useState<TeacherSuiteBillingCycle>('term_4_months');
  const [paymentRef, setPaymentRef] = useState('PAY-TS-VERIFIED-2026');

  const [section, setSection] = useState<WorkspaceSection>('overview');
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);

  // Owner workspace data
  const [lessonNotes, setLessonNotes] = useState<TeacherPersonalLessonNoteRecord[]>([]);
  const [f16Notes, setF16Notes] = useState<F16LectureNoteRecord[]>([]);
  const [f17Guides, setF17Guides] = useState<F17TeachingGuideRecord[]>([]);
  const [documents, setDocuments] = useState<TeacherSuiteDocumentRecord[]>([]);
  const [publications, setPublications] = useState<F18StudentPublicationRecord[]>([]);
  const [sessions, setSessions] = useState<TeacherSuiteSessionRecord[]>([]);
  const [groundedPreview, setGroundedPreview] = useState<CurriculumGroundedContext | null>(null);

  // Forms
  const [lnForm, setLnForm] = useState({
    subject: 'Mathematics',
    classGrade: 'Primary 5',
    topic: 'Fractions and Decimals',
    title: 'Primary 5 Fractions Lesson Note',
    languageCode: 'en',
    objectives: 'Convert simple fractions to decimals\nCompare equivalent fractions accurately',
    contentMarkdown: 'Begin with concrete paper folding to demonstrate halves, quarters, and tenths.'
  });

  const [f16Form, setF16Form] = useState({
    subject: 'Mathematics',
    classGrade: 'Primary 5',
    topic: 'Fractions and Decimals',
    subtopic: 'Equivalent Fractions',
    term: 'Term 1',
    outputLanguage: 'en',
    sourceLessonNoteId: '',
    teacherPreferences: 'Include step-by-step board examples suitable for mixed-ability learners.'
  });

  // English-only microphone input for F16 generation (explicit user activation, zero TTS)
  const [f16VoiceTranscript, setF16VoiceTranscript] = useState('');
  const [f16VoiceStatus, setF16VoiceStatus] = useState<VoiceInputStatus>('idle');
  const [f16VoiceError, setF16VoiceError] = useState<string | null>(null);
  const f16VoiceControllerRef = useRef<EnglishVoiceInputController | null>(null);

  useEffect(() => {
    return () => {
      f16VoiceControllerRef.current?.dispose();
      f16VoiceControllerRef.current = null;
    };
  }, []);

  const [f17Form, setF17Form] = useState({
    subject: 'Mathematics',
    classGrade: 'Primary 5',
    topic: 'Fractions and Decimals',
    durationMinutes: 40,
    sourceLessonNoteId: '',
    sourceLectureNoteId: '',
    teacherPreferences: 'Focus on active formative checks and clear misconception remedies.'
  });

  const [f18Form, setF18Form] = useState({
    lectureNoteId: '',
    tenantId: 'tenant-greenfield',
    schoolId: 'school-greenfield',
    applicationInstanceId: 'inst-greenfield-01',
    academicSession: '2025/2026',
    term: 'Second Term',
    classGrade: 'Primary 5',
    schoolAuthorizationReference: 'AUTH-SCH-2026-01'
  });

  const [trcnForm, setTrcnForm] = useState({
    trcnRegistrationNumber: '',
    qualification: 'B.Ed Mathematics',
    issuingState: 'Lagos'
  });
  const [trcnSubmitting, setTrcnSubmitting] = useState(false);
  const [trcnRefreshing, setTrcnRefreshing] = useState(false);

  const [affForm, setAffForm] = useState({
    tenantId: 'tenant-greenfield',
    schoolId: 'school-greenfield',
    schoolName: 'Greenfield Academy Lagos',
    applicationInstanceId: 'inst-greenfield-01',
    roleInSchool: 'Subject Teacher'
  });

  // CMAG Educational Content Distribution (WhatsApp ECD) state
  const [ecdForm, setEcdForm] = useState<{
    publicationId: string;
    recipientScope: CmagEcdRecipientScope;
    studentIdsText: string;
    deliveryFormat: CmagEcdDeliveryFormat;
    scheduledFor: string;
    confirmClassWide: boolean;
  }>({
    publicationId: '',
    recipientScope: 'individual_student',
    studentIdsText: '',
    deliveryFormat: 'whatsapp_formatted',
    scheduledFor: '',
    confirmClassWide: false
  });
  const [ecdPreview, setEcdPreview] = useState<CmagEcdPreviewResponse | null>(null);
  const [ecdDistributions, setEcdDistributions] = useState<CmagEcdDistributionRecord[]>([]);
  const [ecdBusy, setEcdBusy] = useState(false);

  const flashNotice = (msg: string) => {
    setNoticeMsg(msg);
    setErrorMsg(null);
  };

  const loadEcdDistributions = useCallback(async (tenantId?: string) => {
    try {
      const items = await teachersSuiteClient.listEcdDistributions(tenantId ? { tenantId } : undefined);
      setEcdDistributions(items);
    } catch {
      // School affiliation or ECD route may not have active distributions yet
    }
  }, []);

  const loadWorkspaceData = useCallback(async () => {
    const ws = await teachersSuiteClient.getWorkspaceMe();
    setBootstrap(ws);
    setUnsubscribedAuth(null);
    const [lns, f16s, f17s, docs, pubs, sess] = await Promise.all([
      teachersSuiteClient.listLessonNotes(),
      teachersSuiteClient.listF16LectureNotes(),
      teachersSuiteClient.listF17TeachingGuides(),
      teachersSuiteClient.listDocuments(),
      teachersSuiteClient.listF18Publications(),
      teachersSuiteClient.listSessions()
    ]);
    setLessonNotes(lns);
    setF16Notes(f16s);
    setF17Guides(f17s);
    setDocuments(docs);
    setPublications(pubs);
    setSessions(sess);
    const activeAff = ws.schoolAffiliations.find(a => a.status === 'active');
    if (activeAff) {
      void loadEcdDistributions(activeAff.tenantId);
    }
  }, [loadEcdDistributions]);

  const parseEcdStudentIds = (raw: string): string[] =>
    raw
      .split(/[\s,;]+/)
      .map(s => s.trim())
      .filter(Boolean);

  const handlePreviewEcd = async () => {
    const selectedPub = publications.find(p => p.publicationId === ecdForm.publicationId);
    if (!selectedPub) {
      setErrorMsg('Select a published F18 lecture note first.');
      return;
    }
    setEcdBusy(true);
    setErrorMsg(null);
    try {
      const preview = await teachersSuiteClient.previewEcdDistribution({
        tenantId: selectedPub.tenantId,
        publicationId: selectedPub.publicationId,
        publicationVersion: selectedPub.publicationVersion,
        recipientScope: ecdForm.recipientScope,
        studentIds:
          ecdForm.recipientScope === 'individual_student' || ecdForm.recipientScope === 'multiple_students'
            ? parseEcdStudentIds(ecdForm.studentIdsText)
            : undefined,
        classGrade: selectedPub.classGrade,
        subject: selectedPub.subject,
        channel: 'whatsapp',
        deliveryFormat: ecdForm.deliveryFormat,
        preferGuardianForMinors: true
      });
      setEcdPreview(preview);
      flashNotice(
        `Eligibility preview ready: ${preview.eligibleCount} eligible, ${preview.ineligibleCount} ineligible.`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to preview eligible recipients.');
    } finally {
      setEcdBusy(false);
    }
  };

  const handleSubmitEcdDistribution = async (e: React.FormEvent) => {
    e.preventDefault();
    const selectedPub = publications.find(p => p.publicationId === ecdForm.publicationId);
    if (!selectedPub) {
      setErrorMsg('Select a published F18 lecture note to distribute.');
      return;
    }
    const isBroad = ecdForm.recipientScope === 'class' || ecdForm.recipientScope === 'subject';
    if (isBroad && !ecdForm.confirmClassWide) {
      setErrorMsg('Confirm class/subject-wide delivery before sending to multiple authorized students.');
      return;
    }
    setEcdBusy(true);
    setErrorMsg(null);
    try {
      const created = await teachersSuiteClient.createEcdDistribution({
        tenantId: selectedPub.tenantId,
        publicationId: selectedPub.publicationId,
        publicationVersion: selectedPub.publicationVersion,
        recipientScope: ecdForm.recipientScope,
        studentIds:
          ecdForm.recipientScope === 'individual_student' || ecdForm.recipientScope === 'multiple_students'
            ? parseEcdStudentIds(ecdForm.studentIdsText)
            : undefined,
        classGrade: selectedPub.classGrade,
        subject: selectedPub.subject,
        channel: 'whatsapp',
        deliveryFormat: ecdForm.deliveryFormat,
        scheduledFor: ecdForm.scheduledFor ? new Date(ecdForm.scheduledFor).toISOString() : null,
        preferGuardianForMinors: true,
        confirmClassWide: isBroad ? ecdForm.confirmClassWide : undefined,
        idempotencyKey: `ui_ecd_${selectedPub.publicationId}_${Date.now()}`
      });
      setEcdDistributions(prev => [created, ...prev.filter(d => d.id !== created.id)]);
      setEcdPreview(null);
      setEcdForm(prev => ({ ...prev, confirmClassWide: false }));
      flashNotice(
        `Queued private 1-to-1 WhatsApp delivery for ${created.eligibleCount} authorized recipient(s) (${created.ineligibleCount} excluded).`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to queue WhatsApp distribution.');
    } finally {
      setEcdBusy(false);
    }
  };

  const handleRevokeEcd = async (distributionId: string, tenantId: string) => {
    setEcdBusy(true);
    setErrorMsg(null);
    try {
      await teachersSuiteClient.revokeEcdDistribution(distributionId, 'Revoked by teacher from Teacher Suite');
      await loadEcdDistributions(tenantId);
      flashNotice(
        'Distribution revoked: pending/scheduled jobs cancelled and secure links disabled (previously delivered WhatsApp messages cannot be recalled).'
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to revoke distribution.');
    } finally {
      setEcdBusy(false);
    }
  };

  const handleRetryEcdJob = async (jobId: string, tenantId: string) => {
    setEcdBusy(true);
    setErrorMsg(null);
    try {
      await teachersSuiteClient.retryEcdRecipientJob(jobId);
      await loadEcdDistributions(tenantId);
      flashNotice('Revalidated eligibility and re-queued failed WhatsApp recipient job.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to retry recipient job.');
    } finally {
      setEcdBusy(false);
    }
  };

  useEffect(() => {
    void teachersSuiteClient
      .getPriceBook()
      .then(setPlans)
      .catch(() => {
        // Keep empty until network recovers
      });
    if (initialBootstrap || getStoredSessionToken() || typeof document !== 'undefined') {
      void loadWorkspaceData().catch(() => {
        // Unsubscribed, unauthenticated, or expired session stays on entry gate
      });
    }
  }, [initialBootstrap, loadWorkspaceData]);

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErrorMsg(null);
    try {
      if (authMode === 'register') {
        const res = await teachersSuiteClient.register({
          email,
          fullName,
          password,
          displayName: `${fullName.trim()}'s Teacher Workspace`
        });
        setUnsubscribedAuth({
          email: res.identity.email,
          fullName: res.identity.fullName,
          csuid: res.identity.csuid
        });
        flashNotice('Universal CSUID created. Activate an individual Teacher Suite subscription to enter your workspace.');
      } else {
        const res = await teachersSuiteClient.login({ email, password, deviceLabel: 'Teacher Suite PWA' });
        if (res.entitlement.canEnterWorkspace) {
          await loadWorkspaceData();
          flashNotice('Signed in securely to your exclusive Teacher Suite workspace.');
        } else {
          setUnsubscribedAuth({
            email: res.identity.email,
            fullName: res.identity.fullName,
            csuid: res.identity.csuid
          });
          flashNotice('Identity verified. Activate an individual subscription below to unlock your personal workspace.');
        }
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Authentication failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleActivateSubscription = async () => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const chosenPlan = plans.find(p => p.billingCycle === selectedCycle);
      await teachersSuiteClient.activateSubscription({
        billingCycle: selectedCycle,
        paymentReference: paymentRef.trim() || `PAY-TS-${Date.now()}`
      });
      await loadWorkspaceData();
      flashNotice(`Individual subscription activated (${chosenPlan?.displayName || selectedCycle}).`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Subscription activation failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleSignOut = async () => {
    setBusy(true);
    await teachersSuiteClient.logout();
    setBootstrap(null);
    setUnsubscribedAuth(null);
    setLessonNotes([]);
    setF16Notes([]);
    setF17Guides([]);
    setDocuments([]);
    setPublications([]);
    setSessions([]);
    setBusy(false);
    flashNotice('Signed out and cleared local session data from this device.');
    onSignedOut?.();
  };

  const handleCreateLessonNote = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErrorMsg(null);
    try {
      await teachersSuiteClient.createLessonNote({
        subject: lnForm.subject,
        classGrade: lnForm.classGrade,
        topic: lnForm.topic,
        title: lnForm.title,
        languageCode: lnForm.languageCode,
        learningObjectives: lnForm.objectives
          .split('\n')
          .map(s => s.trim())
          .filter(Boolean),
        contentMarkdown: lnForm.contentMarkdown
      });
      await loadWorkspaceData();
      flashNotice('Personal lesson note saved with independent provenance.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save lesson note.');
    } finally {
      setBusy(false);
    }
  };

  const handleToggleF16Voice = () => {
    if (!f16VoiceControllerRef.current) {
      f16VoiceControllerRef.current = createEnglishVoiceInputController({
        locale: 'en-NG',
        onTranscriptChange: text => setF16VoiceTranscript(text),
        onStatusChange: (status, msg) => {
          setF16VoiceStatus(status);
          setF16VoiceError(msg || null);
        }
      });
    }
    const ctrl = f16VoiceControllerRef.current;
    if (ctrl.getStatus() === 'listening') {
      ctrl.stop();
    } else {
      ctrl.start();
    }
  };

  const handleApplyF16VoiceInstruction = () => {
    const parsed = parseEnglishCurriculumInstruction(f16VoiceTranscript);
    setF16Form(prev => ({
      ...prev,
      subject: parsed.detectedSubject || prev.subject,
      classGrade: parsed.detectedClassGrade || prev.classGrade,
      term: parsed.detectedTerm || prev.term,
      outputLanguage: parsed.detectedOutputLanguage || prev.outputLanguage,
      topic: parsed.topicHint || prev.topic
    }));
    flashNotice(
      `Applied English voice instruction (${parsed.detectedOutputLanguage || f16Form.outputLanguage} text output).`
    );
  };

  const handleGenerateF16 = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await teachersSuiteClient.generateF16LectureNote({
        filter: {
          subject: f16Form.subject,
          classGrade: f16Form.classGrade,
          topic: f16Form.topic,
          subtopic: f16Form.subtopic || undefined,
          term: f16Form.term || undefined,
          outputLanguage: f16Form.outputLanguage || 'en',
          inputLanguage: 'en',
          operation: 'native_generation'
        },
        sourceLessonNoteId: f16Form.sourceLessonNoteId || null,
        teacherPreferences: f16Form.teacherPreferences
      });
      setGroundedPreview(res.curriculumContext);
      await loadWorkspaceData();
      flashNotice(`Generated F16 Lecture Note "${res.lectureNote.title}" via Central AI Gateway.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to generate F16 lecture note.');
    } finally {
      setBusy(false);
    }
  };

  const handleGenerateF17 = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await teachersSuiteClient.generateF17TeachingGuide({
        filter: {
          subject: f17Form.subject,
          classGrade: f17Form.classGrade,
          topic: f17Form.topic
        },
        durationMinutes: Number(f17Form.durationMinutes) || 40,
        sourceLessonNoteId: f17Form.sourceLessonNoteId || null,
        sourceLectureNoteId: f17Form.sourceLectureNoteId || null,
        teacherPreferences: f17Form.teacherPreferences
      });
      await loadWorkspaceData();
      flashNotice(`Generated F17 Teaching Guide "${res.teachingGuide.title}".`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to generate F17 teaching guide.');
    } finally {
      setBusy(false);
    }
  };

  const handleExportPdf = async (
    documentType: 'lesson_note' | 'f16_lecture_note' | 'f17_teaching_guide',
    sourceEntityId: string,
    format: 'pdf' | 'html' | 'markdown' = 'pdf'
  ) => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const doc = await teachersSuiteClient.exportDocumentPdf(documentType, sourceEntityId, format);
      await loadWorkspaceData();
      flashNotice(`Exported ${format.toUpperCase()} "${doc.title}" (${Math.max(1, Math.round(doc.byteLength / 1024))} KB).`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Document export failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleDownloadPdf = async (doc: TeacherSuiteDocumentRecord) => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const blob = await teachersSuiteClient.downloadDocumentBlob(doc.documentId);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${doc.title.replace(/[^a-zA-Z0-9_-]+/g, '_')}.pdf`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Download failed.');
    } finally {
      setBusy(false);
    }
  };

  const handlePublishF18 = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErrorMsg(null);
    try {
      const pub = await teachersSuiteClient.publishF16ToF18(f18Form);
      await loadWorkspaceData();
      flashNotice(`Published F18 Student Lecture Notes "${pub.title}" (v${pub.publicationVersion}) to Curriculum Flow.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'F18 publication failed.');
    } finally {
      setBusy(false);
    }
  };

  // ===========================================================================
  // PUBLIC F0 ENTRY GATE (ZERO PRIVATE WORKSPACE DATA RENDERED UNAUTHENTICATED)
  // ===========================================================================
  if (!bootstrap) {
    return (
      <div className="min-h-screen bg-stone-50 text-slate-900 flex flex-col">
        <OfflineIndicator />
        <header className="h-16 bg-white border-b border-slate-200 px-4 sm:px-6 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-lg bg-slate-900 text-teal-400 flex items-center justify-center font-semibold text-sm">
              TS
            </div>
            <div>
              <h1 className="text-sm sm:text-base font-semibold tracking-tight text-slate-900 leading-none">
                Curriculum Server Teacher&apos;s Suite
              </h1>
              <p className="text-xs text-slate-500 mt-0.5">Individual Teacher Workspace &amp; Curriculum Studio</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <PWAInstallButton />
            {onExitToPlatform && (
              <button
                type="button"
                onClick={onExitToPlatform}
                className="min-h-[40px] px-3 text-sm font-medium text-slate-600 hover:text-slate-900"
              >
                Platform Home
              </button>
            )}
          </div>
        </header>

        <main className="flex-1 max-w-5xl w-full mx-auto px-4 sm:px-6 py-8 sm:py-12 grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
          <section className="lg:col-span-6 space-y-6">
            <div className="space-y-3">
              <p className="text-xs font-semibold uppercase tracking-wider text-teal-700">
                F0 Exclusive Individual Ownership
              </p>
              <h2 className="text-2xl sm:text-3xl font-semibold tracking-tight text-slate-900 leading-tight">
                Your portable teaching studio, grounded in official curriculum standards.
              </h2>
              <p className="text-sm sm:text-base text-slate-600 leading-relaxed">
                Prepare personal Lesson Notes, curriculum-aligned F16 Lecture Notes, classroom-ready F17 Teaching
                Guides, and publish approved F18 Student Lecture Notes directly into authorized Curriculum Flow
                classes—while keeping complete personal ownership across schools.
              </p>
            </div>

            <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-slate-900">Control Plane Subscription Plans</h3>
                <span className="text-xs text-slate-500">Configurable Price Book</span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {(plans.length
                  ? plans
                  : [
                      {
                        planCode: 'TEACHERS_SUITE_TERM' as const,
                        billingCycle: 'term_4_months' as const,
                        displayName: 'Individual Term Plan',
                        durationMonths: 4 as const,
                        termsCovered: 1 as const,
                        currency: 'NGN' as const,
                        amountNgn: 13000,
                        gracePeriodDays: 7,
                        monthlyAiGenerationQuota: 150,
                        monthlyAiTokenCap: 750000,
                        priceSource: 'control_plane_price_book' as const,
                        editableInControlPlane: true as const,
                        updatedAt: ''
                      },
                      {
                        planCode: 'TEACHERS_SUITE_ACADEMIC_SESSION' as const,
                        billingCycle: 'academic_session_12_months' as const,
                        displayName: 'Academic Session Plan',
                        durationMonths: 12 as const,
                        termsCovered: 3 as const,
                        currency: 'NGN' as const,
                        amountNgn: 35000,
                        gracePeriodDays: 7,
                        monthlyAiGenerationQuota: 200,
                        monthlyAiTokenCap: 1000000,
                        priceSource: 'control_plane_price_book' as const,
                        editableInControlPlane: true as const,
                        updatedAt: ''
                      }
                    ]
                ).map(plan => (
                  <button
                    key={plan.planCode}
                    type="button"
                    onClick={() => setSelectedCycle(plan.billingCycle)}
                    className={`text-left p-4 rounded-lg border transition-colors ${
                      selectedCycle === plan.billingCycle
                        ? 'border-teal-700 bg-teal-50/40'
                        : 'border-slate-200 hover:border-slate-300 bg-white'
                    }`}
                  >
                    <div className="text-xs font-medium text-slate-500">
                      {plan.durationMonths} Months ({plan.termsCovered} {plan.termsCovered === 1 ? 'Term' : 'Terms'})
                    </div>
                    <div className="text-xl font-semibold text-slate-900 tabular-nums mt-1">
                      &#8358;{plan.amountNgn.toLocaleString()}
                    </div>
                    <div className="text-xs text-slate-600 mt-1.5">
                      {plan.gracePeriodDays}-day renewal grace &middot; {plan.monthlyAiGenerationQuota} AI runs/mo
                    </div>
                  </button>
                ))}
              </div>
            </div>
          </section>

          <section className="lg:col-span-6 bg-white border border-slate-200 rounded-xl p-6 shadow-xs">
            {errorMsg && (
              <div className="mb-4 p-3 rounded-lg bg-red-50 border border-red-200 text-sm text-red-800">{errorMsg}</div>
            )}
            {noticeMsg && (
              <div className="mb-4 p-3 rounded-lg bg-teal-50 border border-teal-200 text-sm text-teal-900">
                {noticeMsg}
              </div>
            )}

            {unsubscribedAuth ? (
              <div className="space-y-4">
                <div className="flex items-center gap-2 text-teal-700 text-sm font-semibold">
                  <ShieldCheck className="w-4 h-4" />
                  <span>Individual Identity Verified ({unsubscribedAuth.csuid})</span>
                </div>
                <p className="text-sm text-slate-600">
                  Signed in as <strong>{unsubscribedAuth.fullName}</strong> ({unsubscribedAuth.email}). Complete
                  verified individual subscription activation to enter your exclusive Teacher&apos;s Suite workspace.
                </p>
                <label className="block text-sm">
                  <span className="text-slate-700 font-medium">Verified Payment Reference</span>
                  <input
                    type="text"
                    value={paymentRef}
                    onChange={e => setPaymentRef(e.target.value)}
                    className="mt-1 w-full min-h-[44px] px-3 rounded-lg border border-slate-300 text-sm"
                  />
                </label>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleActivateSubscription()}
                  className="w-full min-h-[44px] rounded-lg bg-teal-700 text-white text-sm font-semibold hover:bg-teal-800 disabled:opacity-50"
                >
                  {busy ? 'Activating...' : 'Activate Individual Subscription & Enter Workspace'}
                </button>
                <button
                  type="button"
                  onClick={() => void handleSignOut()}
                  className="w-full min-h-[40px] rounded-lg border border-slate-200 text-sm text-slate-600 hover:bg-slate-50"
                >
                  Sign Out
                </button>
              </div>
            ) : (
              <div>
                <div className="flex border-b border-slate-200 mb-5">
                  <button
                    type="button"
                    onClick={() => setAuthMode('login')}
                    className={`pb-3 px-4 text-sm font-semibold border-b-2 transition-colors ${
                      authMode === 'login'
                        ? 'border-teal-700 text-slate-900'
                        : 'border-transparent text-slate-500 hover:text-slate-700'
                    }`}
                  >
                    Sign In (CSUID)
                  </button>
                  <button
                    type="button"
                    onClick={() => setAuthMode('register')}
                    className={`pb-3 px-4 text-sm font-semibold border-b-2 transition-colors ${
                      authMode === 'register'
                        ? 'border-teal-700 text-slate-900'
                        : 'border-transparent text-slate-500 hover:text-slate-700'
                    }`}
                  >
                    Create Individual CSUID
                  </button>
                </div>

                <form onSubmit={e => void handleAuthSubmit(e)} className="space-y-4">
                  {authMode === 'register' && (
                    <label className="block text-sm">
                      <span className="font-medium text-slate-700">Full Name</span>
                      <input
                        type="text"
                        required
                        value={fullName}
                        onChange={e => setFullName(e.target.value)}
                        placeholder="e.g. Amina Bello"
                        className="mt-1 w-full min-h-[44px] px-3 rounded-lg border border-slate-300 text-sm"
                      />
                    </label>
                  )}
                  <label className="block text-sm">
                    <span className="font-medium text-slate-700">Personal Email</span>
                    <input
                      type="email"
                      required
                      value={email}
                      onChange={e => setEmail(e.target.value)}
                      placeholder="teacher@example.com"
                      className="mt-1 w-full min-h-[44px] px-3 rounded-lg border border-slate-300 text-sm"
                    />
                  </label>
                  <label className="block text-sm">
                    <span className="font-medium text-slate-700">Password (min 10 characters)</span>
                    <input
                      type="password"
                      required
                      minLength={10}
                      value={password}
                      onChange={e => setPassword(e.target.value)}
                      className="mt-1 w-full min-h-[44px] px-3 rounded-lg border border-slate-300 text-sm"
                    />
                  </label>
                  <p className="text-xs text-slate-500">
                    Protected by F0 owner-exclusive access control. School accounts and TRCN numbers cannot enter
                    another teacher&apos;s workspace.
                  </p>
                  <button
                    type="submit"
                    disabled={busy}
                    className="w-full min-h-[44px] rounded-lg bg-slate-900 text-white text-sm font-semibold hover:bg-slate-800 disabled:opacity-50"
                  >
                    {busy ? 'Verifying...' : authMode === 'register' ? 'Create Portable CSUID' : 'Sign In to Workspace'}
                  </button>
                </form>
              </div>
            )}
          </section>
        </main>
      </div>
    );
  }

  // ===========================================================================
  // AUTHENTICATED OWNER WORKSPACE
  // ===========================================================================
  const navItems: Array<{ id: WorkspaceSection; label: string; shortLabel: string; icon: React.ComponentType<{ className?: string }> }> = [
    { id: 'overview', label: 'Overview', shortLabel: 'Home', icon: Layers },
    { id: 'lesson_notes', label: 'Lesson Notes', shortLabel: 'Lessons', icon: ClipboardList },
    { id: 'f16', label: 'F16 Lecture Notes', shortLabel: 'F16 Notes', icon: BookOpen },
    { id: 'f17', label: 'F17 Teaching Guide', shortLabel: 'F17 Guide', icon: GraduationCap },
    { id: 'library_f18', label: 'PDF Library & F18', shortLabel: 'F18 & PDF', icon: Send },
    { id: 'payslips', label: 'My Payslips', shortLabel: 'Payslips', icon: FileText },
    { id: 'legal_privacy', label: 'Legal & Privacy', shortLabel: 'Legal', icon: ShieldCheck },
    { id: 'account', label: 'Account & Security', shortLabel: 'Security', icon: KeyRound }
  ];

  const isReadOnly = bootstrap.entitlement.readOnlyExpiredMode;

  return (
    <div className="min-h-screen bg-stone-50 text-slate-900 flex flex-col">
      <OfflineIndicator />

      {/* Clean 3-Zone Top Bar */}
      <header className="h-16 bg-white border-b border-slate-200 px-4 sm:px-6 flex items-center justify-between sticky top-0 z-30">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-9 h-9 rounded-lg bg-slate-900 text-teal-400 flex items-center justify-center font-semibold text-sm shrink-0">
            TS
          </div>
          <div className="truncate">
            <h1 className="text-sm font-semibold text-slate-900 truncate">{bootstrap.workspace.displayName}</h1>
            <p className="text-xs text-slate-500 truncate">
              {bootstrap.fullName} &middot; {bootstrap.csuid}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <PWAInstallButton />
          <button
            type="button"
            onClick={() => void handleSignOut()}
            className="inline-flex items-center gap-1.5 min-h-[40px] px-3 rounded-lg border border-slate-200 text-sm font-medium text-slate-700 hover:bg-slate-50"
          >
            <LogOut className="w-4 h-4" />
            <span className="hidden sm:inline">Sign Out</span>
          </button>
        </div>
      </header>

      <div className="flex-1 flex max-w-7xl w-full mx-auto">
        {/* Desktop Sidebar */}
        <aside className="hidden lg:flex w-60 shrink-0 flex-col border-r border-slate-200 bg-white p-4 gap-1">
          {navItems.map(item => {
            const Icon = item.icon;
            const active = section === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setSection(item.id)}
                className={`flex items-center gap-2.5 px-3 py-2.5 rounded-lg text-sm font-medium transition-colors text-left ${
                  active ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </aside>

        {/* Main Content Canvas */}
        <main className="flex-1 p-4 sm:p-6 pb-24 lg:pb-8 space-y-6 min-w-0">
          {isReadOnly && (
            <div className="p-4 rounded-xl bg-amber-50 border border-amber-200 text-sm text-amber-950">
              <strong>Read-Only Preservation Mode:</strong> Your subscription and grace period have expired. You retain
              private read-only access and PDF downloads for your existing materials; renew in Account &amp; Security to
              resume editing and AI generation.
            </div>
          )}

          {errorMsg && (
            <div className="p-3.5 rounded-lg bg-red-50 border border-red-200 text-sm text-red-800">{errorMsg}</div>
          )}
          {noticeMsg && (
            <div className="p-3.5 rounded-lg bg-teal-50 border border-teal-200 text-sm text-teal-900">{noticeMsg}</div>
          )}

          {/* OVERVIEW */}
          {section === 'overview' && (
            <div className="space-y-6">
              <div>
                <h2 className="text-xl font-semibold tracking-tight text-slate-900">Workspace Overview</h2>
                <p className="text-sm text-slate-600 mt-1">
                  Personal ownership verified via F0. All AI authoring flows through the Central AI Gateway.
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
                <div className="bg-white border border-slate-200 rounded-xl p-4">
                  <div className="text-xs font-medium text-slate-500">Subscription Entitlement</div>
                  <div className="text-lg font-semibold text-slate-900 mt-1 capitalize">
                    {bootstrap.entitlement.status.replace(/_/g, ' ')}
                  </div>
                  <div className="text-xs text-slate-500 mt-1">
                    {bootstrap.subscription?.billingCycle === 'academic_session_12_months'
                      ? 'Academic Session (12 mo)'
                      : 'Term Plan (4 mo)'}
                  </div>
                </div>
                <div className="bg-white border border-slate-200 rounded-xl p-4">
                  <div className="text-xs font-medium text-slate-500">Monthly AI Quota Remaining</div>
                  <div className="text-lg font-semibold text-slate-900 tabular-nums mt-1">
                    {bootstrap.entitlement.remainingMonthlyAiGenerations} runs
                  </div>
                  <div className="text-xs text-slate-500 tabular-nums mt-1">
                    {bootstrap.entitlement.remainingMonthlyAiTokens.toLocaleString()} tokens left
                  </div>
                </div>
                <div className="bg-white border border-slate-200 rounded-xl p-4">
                  <div className="text-xs font-medium text-slate-500">Personal Assets</div>
                  <div className="text-lg font-semibold text-slate-900 tabular-nums mt-1">
                    {lessonNotes.length + f16Notes.length + f17Guides.length}
                  </div>
                  <div className="text-xs text-slate-500 mt-1">
                    {lessonNotes.length} Lesson &middot; {f16Notes.length} F16 &middot; {f17Guides.length} F17
                  </div>
                </div>
                <div className="bg-white border border-slate-200 rounded-xl p-4">
                  <div className="text-xs font-medium text-slate-500">Published F18 Notes</div>
                  <div className="text-lg font-semibold text-slate-900 tabular-nums mt-1">
                    {publications.filter(p => p.status === 'published').length}
                  </div>
                  <div className="text-xs text-slate-500 mt-1">
                    {bootstrap.schoolAffiliations.filter(a => a.status === 'active').length} active school link(s)
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <button
                  type="button"
                  onClick={() => setSection('lesson_notes')}
                  className="bg-white border border-slate-200 hover:border-teal-600 rounded-xl p-5 text-left transition-colors"
                >
                  <ClipboardList className="w-5 h-5 text-teal-700 mb-3" />
                  <h3 className="text-sm font-semibold text-slate-900">1. Personal Lesson Notes</h3>
                  <p className="text-xs text-slate-600 mt-1">
                    Author independent lesson notes preserved across every school you teach in.
                  </p>
                </button>
                <button
                  type="button"
                  onClick={() => setSection('f16')}
                  className="bg-white border border-slate-200 hover:border-teal-600 rounded-xl p-5 text-left transition-colors"
                >
                  <BookOpen className="w-5 h-5 text-teal-700 mb-3" />
                  <h3 className="text-sm font-semibold text-slate-900">2. F16 Lecture Notes</h3>
                  <p className="text-xs text-slate-600 mt-1">
                    Generate NERDC-grounded lecture notes with worked examples, citations, and PDF export.
                  </p>
                </button>
                <button
                  type="button"
                  onClick={() => setSection('f17')}
                  className="bg-white border border-slate-200 hover:border-teal-600 rounded-xl p-5 text-left transition-colors"
                >
                  <GraduationCap className="w-5 h-5 text-teal-700 mb-3" />
                  <h3 className="text-sm font-semibold text-slate-900">3. F17 Teaching Guide</h3>
                  <p className="text-xs text-slate-600 mt-1">
                    Build timed classroom delivery guides with differentiation and misconception remedies.
                  </p>
                </button>
              </div>
            </div>
          )}

          {/* PERSONAL LESSON NOTES */}
          {section === 'lesson_notes' && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
              <form
                onSubmit={e => void handleCreateLessonNote(e)}
                className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-5 space-y-3.5"
              >
                <h2 className="text-base font-semibold text-slate-900 flex items-center gap-2">
                  <Plus className="w-4 h-4 text-teal-700" /> New Personal Lesson Note
                </h2>
                <div className="grid grid-cols-2 gap-3">
                  <label className="block text-xs">
                    <span className="font-medium text-slate-700">Subject</span>
                    <input
                      type="text"
                      required
                      value={lnForm.subject}
                      onChange={e => setLnForm(p => ({ ...p, subject: e.target.value }))}
                      className="mt-1 w-full min-h-[40px] px-3 rounded-lg border border-slate-300 text-sm"
                    />
                  </label>
                  <label className="block text-xs">
                    <span className="font-medium text-slate-700">Class Grade</span>
                    <input
                      type="text"
                      required
                      value={lnForm.classGrade}
                      onChange={e => setLnForm(p => ({ ...p, classGrade: e.target.value }))}
                      className="mt-1 w-full min-h-[40px] px-3 rounded-lg border border-slate-300 text-sm"
                    />
                  </label>
                </div>
                <label className="block text-xs">
                  <span className="font-medium text-slate-700">Topic</span>
                  <input
                    type="text"
                    required
                    value={lnForm.topic}
                    onChange={e => setLnForm(p => ({ ...p, topic: e.target.value }))}
                    className="mt-1 w-full min-h-[40px] px-3 rounded-lg border border-slate-300 text-sm"
                  />
                </label>
                <div className="grid grid-cols-2 gap-3">
                  <label className="block text-xs">
                    <span className="font-medium text-slate-700">Lesson Title</span>
                    <input
                      type="text"
                      required
                      value={lnForm.title}
                      onChange={e => setLnForm(p => ({ ...p, title: e.target.value }))}
                      className="mt-1 w-full min-h-[40px] px-3 rounded-lg border border-slate-300 text-sm"
                    />
                  </label>
                  <label className="block text-xs">
                    <span className="font-medium text-slate-700">Language</span>
                    <select
                      value={lnForm.languageCode}
                      onChange={e => setLnForm(p => ({ ...p, languageCode: e.target.value }))}
                      className="mt-1 w-full min-h-[40px] px-3 rounded-lg border border-slate-300 text-sm bg-white"
                    >
                      <option value="en">English (LTR)</option>
                      <option value="yo">Yorùbá (LTR)</option>
                      <option value="ig">Igbo (LTR)</option>
                      <option value="ha">Hausa (LTR)</option>
                      <option value="ar">العربية Arabic (RTL)</option>
                      <option value="fr">Français (LTR)</option>
                    </select>
                  </label>
                </div>
                <label className="block text-xs">
                  <span className="font-medium text-slate-700">Learning Objectives (one per line)</span>
                  <textarea
                    rows={3}
                    value={lnForm.objectives}
                    onChange={e => setLnForm(p => ({ ...p, objectives: e.target.value }))}
                    className="mt-1 w-full p-3 rounded-lg border border-slate-300 text-sm"
                  />
                </label>
                <label className="block text-xs">
                  <span className="font-medium text-slate-700">Lesson Plan Outline</span>
                  <textarea
                    rows={4}
                    value={lnForm.contentMarkdown}
                    onChange={e => setLnForm(p => ({ ...p, contentMarkdown: e.target.value }))}
                    className="mt-1 w-full p-3 rounded-lg border border-slate-300 text-sm"
                  />
                </label>
                <button
                  type="submit"
                  disabled={busy || isReadOnly}
                  className="w-full min-h-[44px] rounded-lg bg-teal-700 text-white text-sm font-semibold hover:bg-teal-800 disabled:opacity-50"
                >
                  Save Personal Lesson Note
                </button>
              </form>

              <div className="lg:col-span-7 space-y-3">
                <h2 className="text-base font-semibold text-slate-900">
                  Saved Personal Lesson Notes ({lessonNotes.length})
                </h2>
                {lessonNotes.length === 0 ? (
                  <div className="bg-white border border-slate-200 rounded-xl p-6 text-sm text-slate-500">
                    No personal lesson notes saved yet. Create one on the left to ground F16 Lecture Notes and F17
                    Teaching Guides.
                  </div>
                ) : (
                  lessonNotes.map(note => (
                    <article
                      key={note.id}
                      dir={note.writingDirection || 'ltr'}
                      lang={note.languageCode || 'en'}
                      className="bg-white border border-slate-200 rounded-xl p-4 space-y-2.5"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div>
                          <h3 className="text-sm font-semibold text-slate-900">{note.title}</h3>
                          <p className="text-xs text-slate-500">
                            {note.subject} &middot; {note.classGrade} &middot; {note.topic} &middot; v{note.currentVersion}{' '}
                            &middot; {note.status} &middot; {(note.languageCode || 'en').toUpperCase()}
                          </p>
                        </div>
                        <div className="flex items-center gap-2">
                          {note.status !== 'approved' && !isReadOnly && (
                            <button
                              type="button"
                              onClick={() =>
                                void teachersSuiteClient.approveLessonNote(note.id).then(loadWorkspaceData)
                              }
                              className="px-3 py-1.5 rounded-lg bg-slate-900 text-white text-xs font-medium hover:bg-slate-800"
                            >
                              Approve
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => void handleExportPdf('lesson_note', note.id)}
                            className="px-3 py-1.5 rounded-lg border border-slate-200 text-xs font-medium text-slate-700 hover:bg-slate-50"
                          >
                            Export PDF
                          </button>
                        </div>
                      </div>
                      <p className="text-sm text-slate-700 whitespace-pre-line">{note.contentMarkdown}</p>
                    </article>
                  ))
                )}
              </div>
            </div>
          )}

          {/* F16 LECTURE NOTES */}
          {section === 'f16' && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
              <form
                onSubmit={e => void handleGenerateF16(e)}
                className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-5 space-y-3.5"
              >
                <h2 className="text-base font-semibold text-slate-900 flex items-center gap-2">
                  <Sparkles className="w-4 h-4 text-teal-700" /> Generate F16 Lecture Notes
                </h2>
                <div className="grid grid-cols-2 gap-3">
                  <label className="block text-xs">
                    <span className="font-medium text-slate-700">Subject</span>
                    <input
                      type="text"
                      required
                      value={f16Form.subject}
                      onChange={e => setF16Form(p => ({ ...p, subject: e.target.value }))}
                      className="mt-1 w-full min-h-[40px] px-3 rounded-lg border border-slate-300 text-sm"
                    />
                  </label>
                  <label className="block text-xs">
                    <span className="font-medium text-slate-700">Class Grade</span>
                    <input
                      type="text"
                      required
                      value={f16Form.classGrade}
                      onChange={e => setF16Form(p => ({ ...p, classGrade: e.target.value }))}
                      className="mt-1 w-full min-h-[40px] px-3 rounded-lg border border-slate-300 text-sm"
                    />
                  </label>
                </div>
                <label className="block text-xs">
                  <span className="font-medium text-slate-700">Topic</span>
                  <input
                    type="text"
                    required
                    value={f16Form.topic}
                    onChange={e => setF16Form(p => ({ ...p, topic: e.target.value }))}
                    className="mt-1 w-full min-h-[40px] px-3 rounded-lg border border-slate-300 text-sm"
                  />
                </label>
                <div className="grid grid-cols-2 gap-3">
                  <label className="block text-xs">
                    <span className="font-medium text-slate-700">Output Language</span>
                    <select
                      value={f16Form.outputLanguage}
                      onChange={e => setF16Form(p => ({ ...p, outputLanguage: e.target.value }))}
                      className="mt-1 w-full min-h-[40px] px-3 rounded-lg border border-slate-300 text-sm bg-white"
                    >
                      <option value="en">English (LTR)</option>
                      <option value="yo">Yorùbá (LTR)</option>
                      <option value="ig">Igbo (LTR)</option>
                      <option value="ha">Hausa (LTR)</option>
                      <option value="ar">العربية Arabic (RTL)</option>
                      <option value="fr">Français (LTR)</option>
                    </select>
                  </label>
                  <label className="block text-xs">
                    <span className="font-medium text-slate-700">Term</span>
                    <select
                      value={f16Form.term}
                      onChange={e => setF16Form(p => ({ ...p, term: e.target.value }))}
                      className="mt-1 w-full min-h-[40px] px-3 rounded-lg border border-slate-300 text-sm bg-white"
                    >
                      <option value="Term 1">Term 1</option>
                      <option value="Term 2">Term 2</option>
                      <option value="Term 3">Term 3</option>
                    </select>
                  </label>
                </div>
                <div className="p-3 rounded-lg bg-stone-50 border border-slate-200 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-slate-700">
                      English Voice Input (en-NG, text output)
                    </span>
                    <button
                      type="button"
                      onClick={handleToggleF16Voice}
                      className={`inline-flex items-center gap-1 px-2.5 py-1 rounded text-xs font-medium border ${
                        f16VoiceStatus === 'listening'
                          ? 'bg-red-50 border-red-300 text-red-700'
                          : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      {f16VoiceStatus === 'listening' ? (
                        <>
                          <MicOff className="w-3.5 h-3.5" /> Stop Mic
                        </>
                      ) : (
                        <>
                          <Mic className="w-3.5 h-3.5" /> Speak English
                        </>
                      )}
                    </button>
                  </div>
                  <textarea
                    rows={2}
                    value={f16VoiceTranscript}
                    onChange={e => setF16VoiceTranscript(e.target.value)}
                    placeholder="Dictate or edit your English instruction here before applying..."
                    className="w-full p-2 rounded-lg border border-slate-300 text-xs bg-white"
                  />
                  {f16VoiceError && <p className="text-xs text-amber-700">{f16VoiceError}</p>}
                  {f16VoiceTranscript.trim() && (
                    <button
                      type="button"
                      onClick={handleApplyF16VoiceInstruction}
                      className="px-3 py-1 rounded bg-slate-900 text-white text-xs font-medium hover:bg-slate-800"
                    >
                      Apply Spoken Instruction
                    </button>
                  )}
                </div>
                <label className="block text-xs">
                  <span className="font-medium text-slate-700">Optional Source Lesson Note</span>
                  <select
                    value={f16Form.sourceLessonNoteId}
                    onChange={e => setF16Form(p => ({ ...p, sourceLessonNoteId: e.target.value }))}
                    className="mt-1 w-full min-h-[40px] px-3 rounded-lg border border-slate-300 text-sm bg-white"
                  >
                    <option value="">None (use official NERDC curriculum)</option>
                    {lessonNotes.map(n => (
                      <option key={n.id} value={n.id}>
                        {n.title} (v{n.currentVersion})
                      </option>
                    ))}
                  </select>
                </label>
                <label className="block text-xs">
                  <span className="font-medium text-slate-700">Teacher Delivery Preferences (Subordinate to NERDC)</span>
                  <textarea
                    rows={3}
                    value={f16Form.teacherPreferences}
                    onChange={e => setF16Form(p => ({ ...p, teacherPreferences: e.target.value }))}
                    className="mt-1 w-full p-3 rounded-lg border border-slate-300 text-sm"
                  />
                </label>
                <button
                  type="submit"
                  disabled={busy || isReadOnly}
                  className="w-full min-h-[44px] rounded-lg bg-teal-700 text-white text-sm font-semibold hover:bg-teal-800 disabled:opacity-50"
                >
                  {busy ? 'Generating via Central AI Gateway...' : 'Generate Curriculum-Grounded F16'}
                </button>
                {groundedPreview && groundedPreview.missingSources.length > 0 && (
                  <div className="p-3 rounded-lg bg-amber-50 border border-amber-200 text-xs text-amber-900 space-y-1">
                    <strong>Curriculum Grounding Transparency:</strong>
                    {groundedPreview.missingSources.map((w, idx) => (
                      <p key={idx}>{w}</p>
                    ))}
                  </div>
                )}
              </form>

              <div className="lg:col-span-7 space-y-4">
                <h2 className="text-base font-semibold text-slate-900">Your F16 Lecture Notes ({f16Notes.length})</h2>
                {f16Notes.length === 0 ? (
                  <div className="bg-white border border-slate-200 rounded-xl p-6 text-sm text-slate-500">
                    Generate your first F16 Lecture Note to review objectives, worked examples, guided exercises, and
                    curriculum citations.
                  </div>
                ) : (
                  f16Notes.map(note => (
                    <article
                      key={note.id}
                      dir={note.writingDirection || 'ltr'}
                      lang={note.languageCode || 'en'}
                      className="bg-white border border-slate-200 rounded-xl p-5 space-y-3"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div>
                          <h3 className="text-sm font-semibold text-slate-900">{note.title}</h3>
                          <p className="text-xs text-slate-500">
                            {note.educationAuthority} &middot; {note.subject} &middot; {note.classGrade} &middot; v
                            {note.currentVersion} &middot; Status: {note.status} &middot; {(note.languageCode || 'en').toUpperCase()}
                            {note.writingDirection === 'rtl' ? ' (RTL)' : ''}
                          </p>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          {!note.publishableToF18 && !isReadOnly && (
                            <button
                              type="button"
                              onClick={() =>
                                void teachersSuiteClient
                                  .approveF16LectureNote(note.id)
                                  .then(() => loadWorkspaceData())
                                  .then(() => flashNotice('F16 Lecture Note approved for F18 student publication.'))
                              }
                              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-slate-900 text-white text-xs font-medium hover:bg-slate-800"
                            >
                              <CheckCircle2 className="w-3.5 h-3.5" /> Approve for F18
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => void handleExportPdf('f16_lecture_note', note.id, 'pdf')}
                            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-slate-200 text-xs font-medium text-slate-700 hover:bg-slate-50"
                          >
                            <FileText className="w-3.5 h-3.5" /> Export PDF
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleExportPdf('f16_lecture_note', note.id, 'html')}
                            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-slate-200 text-xs font-medium text-slate-700 hover:bg-slate-50"
                          >
                            HTML
                          </button>
                        </div>
                      </div>
                      <p className="text-sm text-slate-700 leading-relaxed">{note.sections.overview}</p>
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                        <div className="bg-stone-50 rounded-lg p-3 border border-slate-100">
                          <div className="font-semibold text-slate-900 mb-1.5">Key Concepts</div>
                          {note.sections.keyConceptsAndExplanations.map((c, idx) => (
                            <p key={idx} className="text-slate-700 mb-1">
                              <strong>{c.heading}:</strong> {c.explanation}
                            </p>
                          ))}
                        </div>
                        <div className="bg-stone-50 rounded-lg p-3 border border-slate-100">
                          <div className="font-semibold text-slate-900 mb-1.5">
                            Citations ({note.citations.length})
                          </div>
                          {note.citations.map((cit, idx) => (
                            <p key={idx} className="text-slate-600 mb-1">
                              [P{cit.precedenceRank}] {cit.title}
                            </p>
                          ))}
                        </div>
                      </div>
                    </article>
                  ))
                )}
              </div>
            </div>
          )}

          {/* F17 TEACHING GUIDE */}
          {section === 'f17' && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
              <form
                onSubmit={e => void handleGenerateF17(e)}
                className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-5 space-y-3.5"
              >
                <h2 className="text-base font-semibold text-slate-900 flex items-center gap-2">
                  <GraduationCap className="w-4 h-4 text-teal-700" /> Generate F17 Teaching Guide
                </h2>
                <div className="grid grid-cols-2 gap-3">
                  <label className="block text-xs">
                    <span className="font-medium text-slate-700">Subject</span>
                    <input
                      type="text"
                      required
                      value={f17Form.subject}
                      onChange={e => setF17Form(p => ({ ...p, subject: e.target.value }))}
                      className="mt-1 w-full min-h-[40px] px-3 rounded-lg border border-slate-300 text-sm"
                    />
                  </label>
                  <label className="block text-xs">
                    <span className="font-medium text-slate-700">Duration (mins)</span>
                    <input
                      type="number"
                      min={20}
                      max={120}
                      value={f17Form.durationMinutes}
                      onChange={e => setF17Form(p => ({ ...p, durationMinutes: Number(e.target.value) }))}
                      className="mt-1 w-full min-h-[40px] px-3 rounded-lg border border-slate-300 text-sm tabular-nums"
                    />
                  </label>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <label className="block text-xs">
                    <span className="font-medium text-slate-700">Class Grade</span>
                    <input
                      type="text"
                      required
                      value={f17Form.classGrade}
                      onChange={e => setF17Form(p => ({ ...p, classGrade: e.target.value }))}
                      className="mt-1 w-full min-h-[40px] px-3 rounded-lg border border-slate-300 text-sm"
                    />
                  </label>
                  <label className="block text-xs">
                    <span className="font-medium text-slate-700">Topic</span>
                    <input
                      type="text"
                      required
                      value={f17Form.topic}
                      onChange={e => setF17Form(p => ({ ...p, topic: e.target.value }))}
                      className="mt-1 w-full min-h-[40px] px-3 rounded-lg border border-slate-300 text-sm"
                    />
                  </label>
                </div>
                <label className="block text-xs">
                  <span className="font-medium text-slate-700">Link F16 Lecture Note (F17 inherits language)</span>
                  <select
                    value={f17Form.sourceLectureNoteId}
                    onChange={e => setF17Form(p => ({ ...p, sourceLectureNoteId: e.target.value }))}
                    className="mt-1 w-full min-h-[40px] px-3 rounded-lg border border-slate-300 text-sm bg-white"
                  >
                    <option value="">None</option>
                    {f16Notes.map(n => (
                      <option key={n.id} value={n.id}>
                        {n.title} (v{n.currentVersion}, {(n.languageCode || 'en').toUpperCase()})
                      </option>
                    ))}
                  </select>
                </label>
                <button
                  type="submit"
                  disabled={busy || isReadOnly}
                  className="w-full min-h-[44px] rounded-lg bg-teal-700 text-white text-sm font-semibold hover:bg-teal-800 disabled:opacity-50"
                >
                  {busy ? 'Building Classroom Guide...' : 'Generate Classroom Teaching Guide'}
                </button>
              </form>

              <div className="lg:col-span-7 space-y-4">
                <h2 className="text-base font-semibold text-slate-900">
                  Classroom Teaching Guides ({f17Guides.length})
                </h2>
                {f17Guides.length === 0 ? (
                  <div className="bg-white border border-slate-200 rounded-xl p-6 text-sm text-slate-500">
                    No F17 Teaching Guides yet. Synthesize one from your Lesson Notes and F16 Lecture Notes.
                  </div>
                ) : (
                  f17Guides.map(guide => (
                    <article
                      key={guide.id}
                      dir={guide.writingDirection || 'ltr'}
                      lang={guide.languageCode || 'en'}
                      className="bg-white border border-slate-200 rounded-xl p-5 space-y-3"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div>
                          <h3 className="text-sm font-semibold text-slate-900">{guide.title}</h3>
                          <p className="text-xs text-slate-500 tabular-nums">
                            {guide.durationMinutes} min &middot; v{guide.currentVersion} &middot; {guide.status} &middot;{' '}
                            {(guide.languageCode || 'en').toUpperCase()}
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => void handleExportPdf('f17_teaching_guide', guide.id)}
                          className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-slate-200 text-xs font-medium text-slate-700 hover:bg-slate-50"
                        >
                          <FileText className="w-3.5 h-3.5" /> Export PDF
                        </button>
                      </div>
                      <p className="text-sm text-slate-700">{guide.sections.lessonIntroduction}</p>
                      <div className="space-y-1.5">
                        {guide.sections.teachingSequence.map((step, idx) => (
                          <div
                            key={idx}
                            className="flex items-start justify-between gap-3 text-xs p-2.5 rounded-lg bg-stone-50 border border-slate-100"
                          >
                            <div>
                              <strong className="text-slate-900">{step.stage}:</strong> {step.teacherExplanation}
                            </div>
                            <span className="font-semibold text-teal-800 tabular-nums shrink-0">
                              {step.durationMinutes}m
                            </span>
                          </div>
                        ))}
                      </div>
                    </article>
                  ))
                )}
              </div>
            </div>
          )}

          {/* LIBRARY & F18 PUBLISHING */}
          {section === 'library_f18' && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
              <form
                onSubmit={e => void handlePublishF18(e)}
                className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-5 space-y-3.5"
              >
                <h2 className="text-base font-semibold text-slate-900 flex items-center gap-2">
                  <Send className="w-4 h-4 text-teal-700" /> Publish Approved F16 to F18 (Curriculum Flow)
                </h2>
                <label className="block text-xs">
                  <span className="font-medium text-slate-700">Approved F16 Lecture Note</span>
                  <select
                    required
                    value={f18Form.lectureNoteId}
                    onChange={e => setF18Form(p => ({ ...p, lectureNoteId: e.target.value }))}
                    className="mt-1 w-full min-h-[40px] px-3 rounded-lg border border-slate-300 text-sm bg-white"
                  >
                    <option value="">Select approved F16...</option>
                    {f16Notes
                      .filter(n => n.publishableToF18)
                      .map(n => (
                        <option key={n.id} value={n.id}>
                          {n.title} (v{n.currentVersion})
                        </option>
                      ))}
                  </select>
                </label>
                <div className="grid grid-cols-2 gap-3">
                  <label className="block text-xs">
                    <span className="font-medium text-slate-700">Academic Session</span>
                    <input
                      type="text"
                      required
                      value={f18Form.academicSession}
                      onChange={e => setF18Form(p => ({ ...p, academicSession: e.target.value }))}
                      className="mt-1 w-full min-h-[40px] px-3 rounded-lg border border-slate-300 text-sm"
                    />
                  </label>
                  <label className="block text-xs">
                    <span className="font-medium text-slate-700">Class Grade</span>
                    <input
                      type="text"
                      required
                      value={f18Form.classGrade}
                      onChange={e => setF18Form(p => ({ ...p, classGrade: e.target.value }))}
                      className="mt-1 w-full min-h-[40px] px-3 rounded-lg border border-slate-300 text-sm"
                    />
                  </label>
                </div>
                <label className="block text-xs">
                  <span className="font-medium text-slate-700">School Authorization Reference</span>
                  <input
                    type="text"
                    required
                    value={f18Form.schoolAuthorizationReference}
                    onChange={e => setF18Form(p => ({ ...p, schoolAuthorizationReference: e.target.value }))}
                    className="mt-1 w-full min-h-[40px] px-3 rounded-lg border border-slate-300 text-sm"
                  />
                </label>
                <p className="text-xs text-slate-500">
                  Requires an active linked school affiliation (configured in Account &amp; Security). Students in the
                  matching school, class, and session immediately see published notes inside Curriculum Flow.
                </p>
                <button
                  type="submit"
                  disabled={busy || isReadOnly}
                  className="w-full min-h-[44px] rounded-lg bg-slate-900 text-white text-sm font-semibold hover:bg-slate-800 disabled:opacity-50"
                >
                  Publish to Curriculum Flow F18
                </button>
              </form>

              <div className="lg:col-span-7 space-y-5">
                <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
                  <h3 className="text-sm font-semibold text-slate-900">
                    Owner-Only PDF Document Library ({documents.length})
                  </h3>
                  {documents.length === 0 ? (
                    <p className="text-xs text-slate-500">Export any Lesson Note, F16, or F17 guide to see it here.</p>
                  ) : (
                    <div className="divide-y divide-slate-100">
                      {documents.map(doc => (
                        <div key={doc.documentId} className="py-2.5 flex items-center justify-between gap-3">
                          <div className="min-w-0">
                            <p className="text-sm font-medium text-slate-900 truncate">{doc.title}</p>
                            <p className="text-xs text-slate-500 tabular-nums">
                              {doc.documentType} &middot; {Math.max(1, Math.round(doc.byteLength / 1024))} KB &middot;
                              sha256:{doc.checksumSha256.slice(0, 10)}
                            </p>
                          </div>
                          <button
                            type="button"
                            onClick={() => void handleDownloadPdf(doc)}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 text-xs font-medium text-slate-700 hover:bg-slate-50 shrink-0"
                          >
                            <Download className="w-3.5 h-3.5" /> PDF
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
                  <h3 className="text-sm font-semibold text-slate-900">
                    F18 Student Publications ({publications.length})
                  </h3>
                  {publications.length === 0 ? (
                    <p className="text-xs text-slate-500">No F18 publications yet.</p>
                  ) : (
                    <div className="space-y-2.5">
                      {publications.map(pub => (
                        <div
                          key={pub.publicationId}
                          className="p-3 rounded-lg border border-slate-200 flex flex-wrap items-center justify-between gap-3"
                        >
                          <div>
                            <p className="text-sm font-semibold text-slate-900">{pub.title}</p>
                            <p className="text-xs text-slate-500">
                              {pub.schoolId} &middot; {pub.classGrade} &middot; {pub.academicSession} &middot; Status:{' '}
                              {pub.status}
                            </p>
                          </div>
                          {pub.status === 'published' && !isReadOnly && (
                            <button
                              type="button"
                              onClick={() =>
                                void teachersSuiteClient
                                  .withdrawF18Publication(pub.publicationId, 'Withdrawn by teacher')
                                  .then(() => loadWorkspaceData())
                                  .then(() => flashNotice('F18 publication withdrawn from student view.'))
                              }
                              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-red-200 text-xs font-medium text-red-700 hover:bg-red-50"
                            >
                              <XCircle className="w-3.5 h-3.5" /> Withdraw
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* CMAG Educational Content Distribution (WhatsApp 1-to-1) */}
                <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h3 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
                        <MessageSquare className="w-4 h-4 text-emerald-700" />
                        Send Approved F18 Notes via WhatsApp (CMAG ECD)
                      </h3>
                      <p className="text-xs text-slate-600 mt-0.5">
                        Private 1-to-1 delivery only to verified student or guardian WhatsApp numbers with explicit NDPA
                        consent. Unverified phone numbers and WhatsApp groups are blocked.
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={ecdBusy}
                      onClick={() => {
                        const activeAff = bootstrap.schoolAffiliations.find(a => a.status === 'active');
                        void loadEcdDistributions(activeAff?.tenantId);
                      }}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-200 text-xs font-medium text-slate-700 hover:bg-slate-50"
                    >
                      <RefreshCw className="w-3.5 h-3.5" /> Refresh Status
                    </button>
                  </div>

                  <form onSubmit={handleSubmitEcdDistribution} className="space-y-3 border-t border-slate-100 pt-3">
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-xs font-medium text-slate-700 mb-1">
                          Published F18 Material
                        </label>
                        <select
                          value={ecdForm.publicationId}
                          onChange={e => {
                            setEcdForm(prev => ({ ...prev, publicationId: e.target.value }));
                            setEcdPreview(null);
                          }}
                          className="w-full min-h-[38px] px-2.5 rounded-lg border border-slate-300 text-xs bg-white"
                          disabled={isReadOnly}
                        >
                          <option value="">Select published F18 note...</option>
                          {publications
                            .filter(p => p.status === 'published')
                            .map(p => (
                              <option key={p.publicationId} value={p.publicationId}>
                                {p.title} ({p.classGrade} · v{p.publicationVersion})
                              </option>
                            ))}
                        </select>
                      </div>

                      <div>
                        <label className="block text-xs font-medium text-slate-700 mb-1">
                          Delivery Format
                        </label>
                        <select
                          value={ecdForm.deliveryFormat}
                          onChange={e =>
                            setEcdForm(prev => ({
                              ...prev,
                              deliveryFormat: e.target.value as CmagEcdDeliveryFormat
                            }))
                          }
                          className="w-full min-h-[38px] px-2.5 rounded-lg border border-slate-300 text-xs bg-white"
                          disabled={isReadOnly}
                        >
                          <option value="whatsapp_formatted">Format A — Structured WhatsApp Message + Secure Link</option>
                          <option value="pdf_lesson_note">Format B — Approved PDF Lesson Note Attachment</option>
                          <option value="secure_learning_link">Format C — Signed Revocable Secure Learning Link</option>
                          <option value="multimedia_bundle">Format D — Primary Note + Supplementary Media Bundle</option>
                        </select>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-xs font-medium text-slate-700 mb-1">
                          Authorized Recipient Scope
                        </label>
                        <select
                          value={ecdForm.recipientScope}
                          onChange={e => {
                            setEcdForm(prev => ({
                              ...prev,
                              recipientScope: e.target.value as CmagEcdRecipientScope,
                              confirmClassWide: false
                            }));
                            setEcdPreview(null);
                          }}
                          className="w-full min-h-[38px] px-2.5 rounded-lg border border-slate-300 text-xs bg-white"
                          disabled={isReadOnly}
                        >
                          <option value="individual_student">Single Authorized Student</option>
                          <option value="multiple_students">Selected Multiple Students</option>
                          <option value="class">Entire Authorized Class (1-to-1 per student)</option>
                          <option value="subject">Authorized Subject Group (1-to-1 per student)</option>
                        </select>
                      </div>

                      <div>
                        <label className="block text-xs font-medium text-slate-700 mb-1 flex items-center gap-1">
                          <Clock className="w-3.5 h-3.5 text-slate-500" /> Optional Schedule (Leave blank to send now)
                        </label>
                        <input
                          type="datetime-local"
                          value={ecdForm.scheduledFor}
                          onChange={e => setEcdForm(prev => ({ ...prev, scheduledFor: e.target.value }))}
                          className="w-full min-h-[38px] px-2.5 rounded-lg border border-slate-300 text-xs"
                          disabled={isReadOnly}
                        />
                      </div>
                    </div>

                    {(ecdForm.recipientScope === 'individual_student' ||
                      ecdForm.recipientScope === 'multiple_students') && (
                      <div>
                        <label className="block text-xs font-medium text-slate-700 mb-1">
                          Student ID(s) from School Roster (comma-separated; never phone numbers)
                        </label>
                        <input
                          type="text"
                          value={ecdForm.studentIdsText}
                          onChange={e => setEcdForm(prev => ({ ...prev, studentIdsText: e.target.value }))}
                          placeholder="e.g. stu-001, stu-002"
                          className="w-full min-h-[38px] px-3 rounded-lg border border-slate-300 text-xs"
                          disabled={isReadOnly}
                        />
                      </div>
                    )}

                    {(ecdForm.recipientScope === 'class' || ecdForm.recipientScope === 'subject') && (
                      <label className="flex items-start gap-2 p-2.5 rounded-lg bg-amber-50 border border-amber-200 text-xs text-amber-950">
                        <input
                          type="checkbox"
                          checked={ecdForm.confirmClassWide}
                          onChange={e => setEcdForm(prev => ({ ...prev, confirmClassWide: e.target.checked }))}
                          className="mt-0.5"
                          disabled={isReadOnly}
                        />
                        <span>
                          I confirm that each eligible student or verified guardian in this{' '}
                          {ecdForm.recipientScope === 'class' ? 'class' : 'subject group'} will receive an individual
                          private 1-to-1 WhatsApp message after Layer A + Layer B eligibility and consent checks.
                        </span>
                      </label>
                    )}

                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={isReadOnly || ecdBusy || !ecdForm.publicationId}
                        onClick={() => void handlePreviewEcd()}
                        className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-slate-300 text-xs font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50"
                      >
                        <ShieldCheck className="w-3.5 h-3.5 text-teal-700" />
                        Preview Eligible Recipients
                      </button>

                      <button
                        type="submit"
                        disabled={isReadOnly || ecdBusy || !ecdForm.publicationId}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-emerald-700 text-white text-xs font-semibold hover:bg-emerald-800 disabled:opacity-50"
                      >
                        <Send className="w-3.5 h-3.5" />
                        {ecdForm.scheduledFor ? 'Schedule WhatsApp Delivery' : 'Send via CMAG WhatsApp'}
                      </button>
                    </div>
                  </form>

                  {/* Eligibility Preview Breakdown */}
                  {ecdPreview && (
                    <div className="rounded-lg border border-slate-200 bg-slate-50 p-3.5 space-y-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <span className="font-semibold text-slate-900">
                          Recipient Eligibility Preview — {ecdPreview.titleSanitized} (v{ecdPreview.publicationVersion})
                        </span>
                        <span className="tabular-nums text-slate-700">
                          Eligible: <strong className="text-emerald-700">{ecdPreview.eligibleCount}</strong> &middot;
                          Ineligible: <strong className="text-amber-700">{ecdPreview.ineligibleCount}</strong>
                        </span>
                      </div>
                      <div className="max-h-44 overflow-y-auto divide-y divide-slate-200 bg-white rounded border border-slate-200">
                        {ecdPreview.recipients.map(r => (
                          <div key={r.studentId} className="px-3 py-2 flex items-center justify-between gap-2 text-xs">
                            <div className="min-w-0">
                              <span className="font-medium text-slate-900">{r.studentDisplayLabel}</span>{' '}
                              <span className="text-slate-500">({r.studentId})</span>
                              {r.eligible ? (
                                <p className="text-[11px] text-emerald-700">
                                  Verified {r.recipientKind} destination {r.destinationMasked} · Consent active
                                </p>
                              ) : (
                                <p className="text-[11px] text-amber-800 flex items-center gap-1">
                                  <AlertTriangle className="w-3 h-3 shrink-0" />
                                  {r.ineligibilityReason || r.ineligibilityCode}
                                </p>
                              )}
                            </div>
                            <span
                              className={`px-2 py-0.5 rounded text-[11px] font-medium shrink-0 ${
                                r.eligible ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-900'
                              }`}
                            >
                              {r.eligible ? 'Eligible' : 'Excluded'}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Distribution Tracking & Per-Recipient Delivery Statuses */}
                  <div className="border-t border-slate-100 pt-3 space-y-2.5">
                    <h4 className="text-xs font-semibold text-slate-800 uppercase tracking-wide">
                      Recent WhatsApp Distributions ({ecdDistributions.length})
                    </h4>
                    {ecdDistributions.length === 0 ? (
                      <p className="text-xs text-slate-500">
                        No WhatsApp educational content distributions queued yet for your active school.
                      </p>
                    ) : (
                      <div className="space-y-3">
                        {ecdDistributions.slice(0, 6).map(dist => (
                          <div key={dist.id} className="rounded-lg border border-slate-200 p-3 space-y-2">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div>
                                <p className="text-xs font-semibold text-slate-900">
                                  {dist.titleSanitized}{' '}
                                  <span className="text-slate-500 font-normal">
                                    ({dist.classGrade} · {dist.deliveryFormat} · v{dist.publicationVersion})
                                  </span>
                                </p>
                                <p className="text-[11px] text-slate-500 tabular-nums">
                                  Status: <strong>{dist.status}</strong> &middot; Eligible: {dist.eligibleCount} &middot;
                                  Excluded: {dist.ineligibleCount}
                                  {dist.scheduledFor ? ` · Scheduled: ${new Date(dist.scheduledFor).toLocaleString()}` : ''}
                                </p>
                              </div>
                              {dist.status !== 'revoked' && dist.status !== 'completed' && !isReadOnly && (
                                <button
                                  type="button"
                                  disabled={ecdBusy}
                                  onClick={() => void handleRevokeEcd(dist.id, dist.tenantId)}
                                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-red-200 text-[11px] font-medium text-red-700 hover:bg-red-50"
                                >
                                  <XCircle className="w-3 h-3" /> Cancel / Revoke
                                </button>
                              )}
                            </div>

                            {dist.jobs && dist.jobs.length > 0 && (
                              <div className="divide-y divide-slate-100 border-t border-slate-100 pt-1.5">
                                {dist.jobs.map(job => (
                                  <div
                                    key={job.id}
                                    className="py-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px]"
                                  >
                                    <div>
                                      <span className="font-medium text-slate-800">{job.studentDisplayLabel}</span>{' '}
                                      <span className="text-slate-500">
                                        ({job.recipientKind}
                                        {job.destinationMasked ? ` · ${job.destinationMasked}` : ''})
                                      </span>
                                      {job.lastErrorMessage && (
                                        <span className="block text-amber-800">{job.lastErrorMessage}</span>
                                      )}
                                    </div>
                                    <div className="flex items-center gap-2">
                                      <span className="px-2 py-0.5 rounded bg-slate-100 text-slate-800 font-medium">
                                        {job.status}
                                      </span>
                                      {job.status === 'failed' && !isReadOnly && (
                                        <button
                                          type="button"
                                          disabled={ecdBusy}
                                          onClick={() => void handleRetryEcdJob(job.id, dist.tenantId)}
                                          className="px-2 py-0.5 rounded border border-slate-300 text-slate-700 hover:bg-slate-50 font-medium"
                                        >
                                          Retry
                                        </button>
                                      )}
                                    </div>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* PERSONAL PAYSLIPS & COMPENSATION (F21 SELF-ONLY VIEW) */}
          {section === 'payslips' && (
            <TeacherPayslipsPanel sessionToken={getStoredSessionToken()} />
          )}

          {/* ACCOUNT, TRCN, SCHOOL AFFILIATIONS & SESSION SECURITY */}
          {section === 'account' && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
                <h2 className="text-base font-semibold text-slate-900 flex items-center gap-2">
                  <UserCheck className="w-4 h-4 text-teal-700" /> TRCN Professional Credential
                </h2>
                <p className="text-xs text-slate-600">
                  TRCN verifies professional teacher status only. It never authenticates login or grants access to a
                  Teacher&apos;s Suite workspace.
                </p>
                <TrcnStatusCard
                  record={bootstrap.trcnVerification}
                  formState={trcnForm}
                  submitting={trcnSubmitting}
                  refreshing={trcnRefreshing}
                  onChangeForm={setTrcnForm}
                  onSubmit={() => {
                    setTrcnSubmitting(true);
                    setErrorMsg(null);
                    void teachersSuiteClient
                      .verifyTrcn(trcnForm)
                      .then(async savedTrcn => {
                        await loadWorkspaceData();
                        flashNotice(getTrcnSubmissionNotice(savedTrcn));
                      })
                      .catch(err =>
                        setErrorMsg(
                          err instanceof Error ? err.message : 'TRCN submission failed.'
                        )
                      )
                      .finally(() => setTrcnSubmitting(false));
                  }}
                  onRefreshStatus={() => {
                    setTrcnRefreshing(true);
                    setErrorMsg(null);
                    void teachersSuiteClient
                      .getTrcnStatus()
                      .then(async res => {
                        await loadWorkspaceData();
                        if (res.trcn) {
                          flashNotice(getTrcnSubmissionNotice(res.trcn));
                        } else {
                          flashNotice('No TRCN submission recorded yet.');
                        }
                      })
                      .catch(err =>
                        setErrorMsg(
                          err instanceof Error ? err.message : 'Could not refresh TRCN status.'
                        )
                      )
                      .finally(() => setTrcnRefreshing(false));
                  }}
                />

                <hr className="border-slate-200" />
                <h3 className="text-sm font-semibold text-slate-900">School Affiliations (Independent of Ownership)</h3>
                <p className="text-xs text-slate-600">
                  Link a school instance to publish F18 Student Lecture Notes. Leaving a school never revokes your CSUID
                  or personal Teacher&apos;s Suite materials.
                </p>
                <div className="space-y-2">
                  {bootstrap.schoolAffiliations.map(a => (
                    <div
                      key={a.id}
                      className="p-3 rounded-lg border border-slate-200 flex items-center justify-between text-xs"
                    >
                      <div>
                        <div className="font-semibold text-slate-900">{a.schoolName}</div>
                        <div className="text-slate-500">
                          {a.schoolId} &middot; {a.roleInSchool} &middot; {a.status}
                        </div>
                      </div>
                      {a.status === 'active' && (
                        <button
                          type="button"
                          onClick={() =>
                            void teachersSuiteClient
                              .revokeSchoolAffiliation(a.tenantId, a.applicationInstanceId)
                              .then(() => loadWorkspaceData())
                              .then(() => flashNotice('School affiliation detached; personal workspace preserved.'))
                          }
                          className="px-2.5 py-1 rounded border border-slate-200 text-slate-600 hover:bg-slate-50"
                        >
                          Detach
                        </button>
                      )}
                    </div>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() =>
                    void teachersSuiteClient
                      .linkSchoolAffiliation({
                        applicationInstanceId: affForm.applicationInstanceId,
                        teacherConsented: true
                      })
                      .then(() => loadWorkspaceData())
                      .then(() => flashNotice(`Linked affiliation to ${affForm.schoolName}.`))
                      .catch(err => setErrorMsg(err instanceof Error ? err.message : 'Failed to link affiliation.'))
                  }
                  className="w-full min-h-[40px] rounded-lg border border-teal-700 text-teal-800 text-sm font-medium hover:bg-teal-50"
                >
                  Link {affForm.schoolName} for F18 Publishing
                </button>
              </div>

              <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
                <h2 className="text-base font-semibold text-slate-900">Active Devices &amp; Session Security</h2>
                <div className="space-y-2">
                  {sessions.map(s => (
                    <div key={s.sessionId} className="p-3 rounded-lg border border-slate-200 text-xs">
                      <div className="font-semibold text-slate-900">{s.deviceLabel}</div>
                      <div className="text-slate-500">
                        Issued: {new Date(s.issuedAt).toLocaleString()} &middot; Last seen:{' '}
                        {new Date(s.lastSeenAt).toLocaleTimeString()}
                      </div>
                    </div>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() =>
                    void teachersSuiteClient.revokeAllSessions().then(() => {
                      setBootstrap(null);
                      flashNotice('All active sessions revoked across every device.');
                    })
                  }
                  className="w-full min-h-[44px] rounded-lg border border-red-300 text-red-700 text-sm font-semibold hover:bg-red-50"
                >
                  Revoke All Active Sessions &amp; Sign Out Everywhere
                </button>
              </div>
            </div>
          )}

          {section === 'legal_privacy' && (
            <LegalAndPrivacyPortalPanel
              domain="teachers_suite"
              userRoleLabel="Independent Educator (Personal Account)"
            />
          )}
        </main>
      </div>

      {/* Mobile Thumb-Zone Bottom Navigation (<= 64px, 44px touch targets) */}
      <nav
        aria-label="Teacher's Suite navigation"
        className="lg:hidden fixed bottom-0 inset-x-0 bg-white border-t border-slate-200 z-30 flex overflow-x-auto px-1 py-1 gap-0.5"
      >
        {navItems.map(item => {
          const Icon = item.icon;
          const active = section === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setSection(item.id)}
              className={`min-h-[48px] min-w-[64px] flex-1 flex flex-col items-center justify-center gap-0.5 rounded-md text-[11px] font-medium shrink-0 ${
                active ? 'text-teal-800 bg-teal-50/70' : 'text-slate-500'
              }`}
            >
              <Icon className="w-4 h-4" />
              <span className="truncate max-w-full px-0.5">{item.shortLabel}</span>
            </button>
          );
        })}
      </nav>
    </div>
  );
};
