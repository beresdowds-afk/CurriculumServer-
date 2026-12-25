import crypto from 'crypto';
import type {
  IndependentTextbookQaReport,
  ResolvedEffectiveTextbookPolicy,
  TextbookGenerationPolicyRecord,
  TextbookPolicyRulesPayload
} from '../../packages/shared-types/src/textbookGovernance';
import type { DatabasePool } from '../db/postgres';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import {
  CurriculumRetrievalAdapter,
  type CurriculumRetrievalPort
} from '../curriculum/centralCurriculumAdapters';
import { CentralCurriculumRepository } from '../curriculum/centralCurriculumRepository';
import type { CurriculumTopicRecord } from '../curriculum/centralCurriculumTypes';
import { CentralTextbookError, CentralTextbookRepository } from './centralTextbookRepository';
import { CentralTextbookCoverageService } from './centralTextbookCoverageService';
import {
  GeminiTextbookOperationalAdapter,
  redactSensitiveErrorText,
  type GeminiTextbookProvenance,
  type GeneratedChapterSectionsPayload,
  type GeneratedOutlinePayload,
  type TextbookAiAdapter
} from './geminiTextbookAdapter';
import { TextbookContentValidationAdapter } from './textbookValidationAdapter';
import {
  buildCurriculumSnapshotChecksum,
  compileDynamicGeminiTextbookInstructions,
  resolveEffectiveTextbookPolicy
} from './textbookPolicyEngine';
import { TextbookQualityAssuranceEngine } from './textbookQualityAssuranceEngine';
import type { TextbookGovernanceRepositoryContract } from './textbookGovernanceRepository';
import {
  buildCurriculumRelationshipIndex,
  resolveVerifiedSectionObjectiveMappings,
  validateAndGroundOutlineChapters
} from './curriculumIntegrityEngine';
import { TextbookObservabilityTracker } from './textbookObservability';
import type {
  CentralTextbookChapterRecord,
  CentralTextbookDetail,
  CentralTextbookGenerationJob,
  GenerationFailureClass
} from './centralTextbookTypes';

export type { GeneratedChapterSectionsPayload, GeneratedOutlinePayload, TextbookAiAdapter };

export interface ClassifiedGenerationFailure {
  failureClass: GenerationFailureClass;
  retryable: boolean;
  safeMessage: string;
}

export interface FullTextbookCompletionReport {
  textbookId: string;
  status: 'completed' | 'partial_failure' | 'cancelled';
  totalChapters: number;
  completedChapterIds: string[];
  skippedChapterIds: string[];
  failedChapters: Array<{
    chapterId: string;
    chapterNumber: number;
    title: string;
    error: string;
    failureClass: GenerationFailureClass;
  }>;
  wholeTextbookQaDecision: IndependentTextbookQaReport['qaDecision'] | null;
  wholeTextbookQaScore: number | null;
  coveragePercentage: number | null;
  publicationStatus: CentralTextbookDetail['publicationStatus'];
  durationMs: number;
}

export function classifyGenerationFailure(err: unknown): ClassifiedGenerationFailure {
  const rawMessage = err instanceof Error ? err.message : String(err || 'Unknown generation error');
  const safeMessage = redactSensitiveErrorText(rawMessage);
  const lower = safeMessage.toLowerCase();

  if (lower.includes('cancel')) {
    return { failureClass: 'cancelled', retryable: false, safeMessage };
  }

  const taggedClass = (err as { failureClass?: GenerationFailureClass } | null)?.failureClass;
  if (taggedClass) {
    return {
      failureClass: taggedClass,
      retryable: taggedClass !== 'permanent' && taggedClass !== 'cancelled',
      safeMessage
    };
  }

  if (err instanceof CentralTextbookError) {
    if (
      err.code === 'FORBIDDEN' ||
      err.code === 'NOT_FOUND' ||
      err.code === 'CONFLICT' ||
      err.code === 'APPROVAL_REQUIRED'
    ) {
      return { failureClass: 'permanent', retryable: false, safeMessage };
    }
    if (err.code === 'VALIDATION_ERROR') {
      const permanentValidationPatterns = [
        'gemini_api_key',
        'ai_impersonated_service_account',
        'unsupported',
        'not in centrally allowed',
        'approved',
        'published curriculum',
        'zero approved nerdc topics',
        'credentials',
        'unauthorized',
        'permission denied'
      ];
      if (permanentValidationPatterns.some(p => lower.includes(p))) {
        return { failureClass: 'permanent', retryable: false, safeMessage };
      }
      return { failureClass: 'validation', retryable: true, safeMessage };
    }
  }

  if (
    lower.includes('429') ||
    lower.includes('rate_limit') ||
    lower.includes('rate limit') ||
    lower.includes('resource_exhausted') ||
    lower.includes('too many requests') ||
    lower.includes('quota')
  ) {
    return { failureClass: 'rate_limit', retryable: true, safeMessage };
  }

  if (
    lower.includes('timeout') ||
    lower.includes('timed out') ||
    lower.includes('etimedout') ||
    lower.includes('504') ||
    lower.includes('abort')
  ) {
    return { failureClass: 'timeout', retryable: true, safeMessage };
  }

  if (
    lower.includes('malformed') ||
    lower.includes('json') ||
    lower.includes('schema') ||
    lower.includes('zero chapters') ||
    lower.includes('zero sections') ||
    lower.includes('fabricated')
  ) {
    return { failureClass: 'validation', retryable: true, safeMessage };
  }

  if (
    lower.includes('api key not valid') ||
    lower.includes('invalid_argument') ||
    lower.includes('forbidden') ||
    lower.includes('unauthenticated') ||
    lower.includes('401') ||
    lower.includes('403')
  ) {
    return { failureClass: 'permanent', retryable: false, safeMessage };
  }

  return { failureClass: 'transient', retryable: true, safeMessage };
}

export function computeBackoffDelayMs(
  attempt: number,
  failureClass: GenerationFailureClass,
  baseDelayMs?: number
): number {
  const defaultBase =
    process.env.NODE_ENV === 'test' || process.env.VITEST ? 5 : 500;
  const base = Math.max(0, baseDelayMs ?? defaultBase);
  if (base === 0) return 0;
  const multiplier = failureClass === 'rate_limit' ? 2.5 : 2;
  const exponential = base * Math.pow(multiplier, Math.max(0, attempt - 1));
  const capped = Math.min(30_000, exponential);
  const jitter = Math.floor(Math.random() * Math.max(1, Math.floor(capped * 0.2)));
  return Math.round(capped + jitter);
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isCurriculumRetrievalPort(candidate: unknown): candidate is CurriculumRetrievalPort {
  return Boolean(
    candidate &&
    typeof candidate === 'object' &&
    typeof (candidate as CurriculumRetrievalPort).getSubjectForApprovedPublishedCurriculum === 'function'
  );
}

/**
 * Curriculum-Grounded & Policy-Governed Central Textbook Generation Service.
 * - Retrieves curriculum strictly via CurriculumRetrievalPort (zero cross-domain curriculum SQL).
 * - Enforces authoritative topic -> learning objective graph integrity (never fabricates IDs or assigns wrong-chapter mappings).
 * - Classifies failures (never retries permanent/auth/policy errors) and applies exponential backoff with jitter.
 * - Supports checkpoint restoration, partial-failure recovery, safe cancellation, and durable async queueing.
 * - Runs Chapter-Level QA during chapter generation and Whole-Textbook QA on full textbook completion.
 * - Never auto-publishes or auto-approves generated textbooks.
 */
export class CentralTextbookGenerationService {
  private readonly curriculumPort: CurriculumRetrievalPort;
  private readonly legacyValidator = new TextbookContentValidationAdapter();
  private readonly qaEngine = new TextbookQualityAssuranceEngine();
  private readonly observability: TextbookObservabilityTracker;
  private readonly retryBaseDelayMs?: number;

  constructor(
    private readonly pool: DatabasePool,
    curriculumSource: CurriculumRetrievalPort | CentralCurriculumRepository = new CentralCurriculumRepository(pool),
    private readonly textbookRepo: CentralTextbookRepository = new CentralTextbookRepository(pool),
    private readonly coverageService: CentralTextbookCoverageService = new CentralTextbookCoverageService(
      pool,
      isCurriculumRetrievalPort(curriculumSource)
        ? curriculumSource
        : new CurriculumRetrievalAdapter(curriculumSource)
    ),
    private readonly aiAdapter: TextbookAiAdapter = new GeminiTextbookOperationalAdapter(),
    private readonly governanceRepo?: TextbookGovernanceRepositoryContract,
    options?: {
      observability?: TextbookObservabilityTracker;
      retryBaseDelayMs?: number;
    }
  ) {
    this.curriculumPort = isCurriculumRetrievalPort(curriculumSource)
      ? curriculumSource
      : new CurriculumRetrievalAdapter(curriculumSource);
    this.observability = options?.observability || new TextbookObservabilityTracker({ pool });
    this.retryBaseDelayMs = options?.retryBaseDelayMs;
  }

  private assertEditorialAdmin(actor: VerifiedTenantPrincipal): void {
    if (actor.role !== 'super_admin') {
      throw new CentralTextbookError('FORBIDDEN', 'Only central editorial administrators may initiate textbook generation.');
    }
  }

  private async checkCancelledOrThrow(
    actor: VerifiedTenantPrincipal,
    jobId?: string | null
  ): Promise<void> {
    if (!jobId || typeof this.textbookRepo.isJobCancellationRequested !== 'function') return;
    const cancelled = await this.textbookRepo.isJobCancellationRequested(actor, jobId);
    if (cancelled) {
      throw new CentralTextbookError('CONFLICT', `Generation job ${jobId} was cancelled by operator.`);
    }
  }

  private async persistProvenanceSafely(
    actor: VerifiedTenantPrincipal,
    jobId: string,
    provenance: GeminiTextbookProvenance | undefined,
    extra: {
      correlationId?: string | null;
      failureClass?: GenerationFailureClass | null;
      durationMs?: number | null;
    } = {}
  ): Promise<void> {
    if (typeof this.textbookRepo.updateJobProvenanceAndTelemetry !== 'function') return;
    try {
      await this.textbookRepo.updateJobProvenanceAndTelemetry(actor, jobId, {
        correlationId: extra.correlationId ?? provenance?.correlationId ?? null,
        failureClass: extra.failureClass ?? null,
        tokenUsage: provenance?.usage as Record<string, unknown> | undefined,
        provenanceMetadata: provenance
          ? {
              providerId: provenance.providerId,
              modelId: provenance.modelId,
              authMode: provenance.authMode,
              promptVersion: provenance.promptVersion,
              requestId: provenance.requestId,
              attemptCount: provenance.attemptCount,
              latencyMs: provenance.latencyMs,
              estimatedCostUsd: provenance.estimatedCostUsd,
              generatedAt: provenance.generatedAt
            }
          : undefined,
        durationMs: extra.durationMs ?? provenance?.latencyMs ?? undefined
      });
    } catch {
      // Telemetry enrichment must never fail core generation on lightweight test mocks
    }
  }

  private recordAiProvenanceEvent(
    actor: VerifiedTenantPrincipal,
    eventName: string,
    provenance: GeminiTextbookProvenance | undefined,
    ctx: {
      correlationId?: string;
      jobId?: string;
      textbookId?: string | null;
      chapterId?: string | null;
    }
  ): void {
    if (!provenance) return;
    this.observability.record(
      {
        eventCategory: 'ai_gateway',
        eventName,
        status: 'succeeded',
        correlationId: ctx.correlationId || provenance.correlationId || null,
        jobId: ctx.jobId || null,
        textbookId: ctx.textbookId || null,
        chapterId: ctx.chapterId || null,
        providerId: provenance.providerId,
        modelId: provenance.modelId,
        durationMs: provenance.latencyMs,
        promptTokens: provenance.usage.promptTokens,
        outputTokens: provenance.usage.outputTokens,
        estimatedCostUsd: provenance.estimatedCostUsd,
        metadata: {
          authMode: provenance.authMode,
          promptVersion: provenance.promptVersion,
          requestId: provenance.requestId,
          attemptCount: provenance.attemptCount
        }
      },
      actor
    );
  }

  private async resolvePolicyForScope(
    actor: VerifiedTenantPrincipal,
    scope: {
      educationLevelId: string;
      educationLevelName: string;
      classGradeId: string;
      classGradeName: string;
      subjectId: string;
      subjectName: string;
      curriculumVersionId: string;
      academicSession?: string;
      candidateSubjectRules?: TextbookPolicyRulesPayload;
    }
  ): Promise<ResolvedEffectiveTextbookPolicy | null> {
    if (!this.governanceRepo) return null;

    const applicable = await this.governanceRepo.findApplicablePoliciesForScope(actor, {
      educationLevelId: scope.educationLevelId,
      classGradeId: scope.classGradeId,
      subjectId: scope.subjectId,
      curriculumVersionId: scope.curriculumVersionId,
      academicSession: scope.academicSession
    });

    let effectiveSubjectPolicy: TextbookGenerationPolicyRecord | null = applicable.subjectClassPolicy;
    if (scope.candidateSubjectRules) {
      const nowIso = new Date().toISOString();
      effectiveSubjectPolicy = {
        id: applicable.subjectClassPolicy?.id || 'candidate-preview-policy',
        scopeLevel: 'subject_class',
        educationLevelId: scope.educationLevelId,
        educationLevelName: scope.educationLevelName,
        classGradeId: scope.classGradeId,
        classGradeName: scope.classGradeName,
        subjectId: scope.subjectId,
        subjectName: scope.subjectName,
        curriculumVersionId: scope.curriculumVersionId,
        academicSession: scope.academicSession || '',
        policyCode: applicable.subjectClassPolicy?.policyCode || 'CANDIDATE-PREVIEW',
        title: applicable.subjectClassPolicy?.title || `Candidate Policy for ${scope.subjectName} (${scope.classGradeName})`,
        enabled: true,
        activeVersionId: 'candidate-preview-version',
        currentVersionNumber: (applicable.subjectClassPolicy?.currentVersionNumber || 0) + 1,
        activeVersion: {
          id: 'candidate-preview-version',
          policyId: applicable.subjectClassPolicy?.id || 'candidate-preview-policy',
          versionNumber: (applicable.subjectClassPolicy?.currentVersionNumber || 0) + 1,
          previousVersionId: applicable.subjectClassPolicy?.activeVersionId || null,
          status: 'draft',
          rules: scope.candidateSubjectRules,
          changedFields: ['candidate_preview'],
          changeReason: 'Controlled Super Admin policy preview / test generation',
          createdBy: actor.email || actor.userId || 'super_admin',
          createdAt: nowIso
        },
        createdBy: actor.email || actor.userId || 'super_admin',
        updatedBy: actor.email || actor.userId || 'super_admin',
        createdAt: nowIso,
        updatedAt: nowIso
      };
    }

    return resolveEffectiveTextbookPolicy({
      educationLevelId: scope.educationLevelId,
      educationLevelName: scope.educationLevelName,
      classGradeId: scope.classGradeId,
      classGradeName: scope.classGradeName,
      subjectId: scope.subjectId,
      subjectName: scope.subjectName,
      curriculumVersionId: scope.curriculumVersionId,
      academicSession: scope.academicSession,
      globalPolicy: applicable.globalPolicy,
      classLevelPolicy: applicable.classLevelPolicy,
      subjectClassPolicy: effectiveSubjectPolicy
    });
  }

  /**
   * Resolves effective policy & dynamically compiles Gemini system instructions for Super Admin preview
   * without invoking Gemini or writing textbook records.
   */
  async previewResolvedPolicyAndInstructions(
    actor: VerifiedTenantPrincipal,
    input: {
      subjectIdOrCode: string;
      classGrade: string;
      curriculumVersionId?: string;
      academicSession?: string;
      stage?: 'outline' | 'chapter_sections' | 'section_correction' | 'test_generation';
      candidateRules?: TextbookPolicyRulesPayload;
    }
  ): Promise<{
    resolvedPolicy: ResolvedEffectiveTextbookPolicy;
    compiledSystemInstruction: string;
    curriculumSummary: {
      subjectId: string;
      subjectName: string;
      classGradeId: string;
      classGradeName: string;
      curriculumVersionId: string;
      topicCount: number;
      objectiveCount: number;
      topics: Array<{ id: string; title: string; term: string; objectiveCount: number }>;
      curriculumSnapshotChecksum: string;
    };
  }> {
    this.assertEditorialAdmin(actor);
    if (!this.governanceRepo) {
      throw new CentralTextbookError('VALIDATION_ERROR', 'Governance repository is not configured.');
    }

    let curriculumPayload;
    try {
      curriculumPayload = await this.curriculumPort.getSubjectForApprovedPublishedCurriculum(
        actor,
        input.subjectIdOrCode,
        { versionId: input.curriculumVersionId, classGrade: input.classGrade }
      );
    } catch (err: unknown) {
      throw new CentralTextbookError('VALIDATION_ERROR', redactSensitiveErrorText((err instanceof Error ? err.message : String(err)) || 'Approved/published curriculum validation failed.'));
    }

    const { subject, grade: gradeRecord, topicsForGrade, competencies } = curriculumPayload;
    if (!topicsForGrade || topicsForGrade.length === 0) {
      throw new CentralTextbookError(
        'VALIDATION_ERROR',
        `No approved NERDC topics exist for ${subject.name} (${gradeRecord.name}). Generation is blocked until curriculum topics are authored.`
      );
    }

    const resolvedPolicy = await this.resolvePolicyForScope(actor, {
      educationLevelId: subject.educationLevelId,
      educationLevelName: subject.educationLevelCode || subject.educationLevelId,
      classGradeId: gradeRecord.id,
      classGradeName: gradeRecord.name,
      subjectId: subject.id,
      subjectName: subject.name,
      curriculumVersionId: subject.curriculumVersionId,
      academicSession: input.academicSession,
      candidateSubjectRules: input.candidateRules
    });

    if (!resolvedPolicy) {
      throw new CentralTextbookError('VALIDATION_ERROR', 'Unable to resolve effective textbook generation policy.');
    }

    const stage = input.stage || 'chapter_sections';
    const compiledSystemInstruction = compileDynamicGeminiTextbookInstructions(resolvedPolicy, stage);
    const curriculumSnapshotChecksum = buildCurriculumSnapshotChecksum({
      subject,
      classGrade: gradeRecord.name,
      topics: topicsForGrade,
      competencies
    });

    return {
      resolvedPolicy,
      compiledSystemInstruction,
      curriculumSummary: {
        subjectId: subject.id,
        subjectName: subject.name,
        classGradeId: gradeRecord.id,
        classGradeName: gradeRecord.name,
        curriculumVersionId: subject.curriculumVersionId,
        topicCount: topicsForGrade.length,
        objectiveCount: topicsForGrade.reduce((acc, t) => acc + (t.objectives?.length || 0), 0),
        topics: topicsForGrade.map(t => ({
          id: t.id,
          title: t.title,
          term: t.term,
          objectiveCount: t.objectives?.length || 0
        })),
        curriculumSnapshotChecksum
      }
    };
  }

  /**
   * Durable async enqueue for full textbook generation.
   * Validates curriculum & deduplicates active/idempotent requests, persists a queued job in PostgreSQL,
   * and returns the persistent job immediately without falsely reporting completion.
   */
  async enqueueFullTextbookGeneration(
    actor: VerifiedTenantPrincipal,
    input: {
      subjectIdOrCode: string;
      classGrade: string;
      curriculumVersionId?: string;
      authorName?: string;
      publisherName?: string;
      academicYear?: string;
      idempotencyKey?: string;
      maxAttempts?: number;
      resumeTextbookId?: string;
      correlationId?: string;
    }
  ): Promise<{
    job: CentralTextbookGenerationJob;
    accepted: true;
    deduplicated: boolean;
  }> {
    this.assertEditorialAdmin(actor);
    const correlationId = input.correlationId || crypto.randomUUID();

    if (input.idempotencyKey?.trim()) {
      const existingByKey = await this.textbookRepo.findGenerationJobByIdempotencyKey(actor, input.idempotencyKey.trim());
      if (
        existingByKey &&
        ['queued', 'running', 'paused_for_recovery', 'completed'].includes(existingByKey.status)
      ) {
        return { job: existingByKey, accepted: true, deduplicated: true };
      }
    }

    // Validate approved/published curriculum up front before queueing
    let curriculumPayload;
    try {
      curriculumPayload = await this.curriculumPort.getSubjectForApprovedPublishedCurriculum(
        actor,
        input.subjectIdOrCode,
        { versionId: input.curriculumVersionId, classGrade: input.classGrade }
      );
    } catch (err: unknown) {
      throw new CentralTextbookError(
        'VALIDATION_ERROR',
        redactSensitiveErrorText(err instanceof Error ? err.message : 'Approved/published curriculum validation failed.')
      );
    }

    const { subject, grade: gradeRecord, topicsForGrade } = curriculumPayload;
    if (!topicsForGrade || topicsForGrade.length === 0) {
      throw new CentralTextbookError(
        'VALIDATION_ERROR',
        `Cannot enqueue textbook generation: zero approved NERDC topics exist for ${subject.name} (${gradeRecord.name}).`
      );
    }

    const activeExisting = await this.textbookRepo.findActiveJobForScope(actor, {
      curriculumVersionId: subject.curriculumVersionId,
      subjectId: subject.id,
      classGradeName: gradeRecord.name,
      jobType: 'full_textbook'
    });
    if (activeExisting) {
      return { job: activeExisting, accepted: true, deduplicated: true };
    }

    const execMeta = this.aiAdapter.getExecutionMetadata?.() ?? {
      model: 'gemini-4-hydrogen',
      promptVersion: 'nerdc-textbook-gemini-v4.0',
      generationConfig: {}
    };

    const job = await this.textbookRepo.createGenerationJob(actor, {
      textbookId: input.resumeTextbookId || null,
      curriculumVersionId: subject.curriculumVersionId,
      subjectId: subject.id,
      classGradeName: gradeRecord.name,
      jobType: 'full_textbook',
      maxAttempts: input.maxAttempts ?? 3,
      idempotencyKey: input.idempotencyKey?.trim() || null,
      geminiModel: execMeta.model,
      promptVersion: execMeta.promptVersion,
      generationConfig: execMeta.generationConfig,
      isTestGeneration: false,
      payload: {
        subjectIdOrCode: input.subjectIdOrCode,
        classGrade: gradeRecord.name,
        curriculumVersionId: subject.curriculumVersionId,
        authorName: input.authorName || null,
        publisherName: input.publisherName || null,
        academicYear: input.academicYear || '',
        resumeTextbookId: input.resumeTextbookId || null,
        correlationId
      }
    });

    await this.persistProvenanceSafely(actor, job.id, undefined, { correlationId });
    this.observability.record(
      {
        eventCategory: 'generation',
        eventName: 'generation_requested',
        status: 'started',
        correlationId,
        jobId: job.id,
        textbookId: input.resumeTextbookId || null,
        modelId: execMeta.model,
        metadata: {
          jobType: 'full_textbook',
          subjectId: subject.id,
          classGrade: gradeRecord.name,
          topicCount: topicsForGrade.length
        }
      },
      actor
    );

    return { job, accepted: true, deduplicated: false };
  }

  async cancelJob(
    actor: VerifiedTenantPrincipal,
    jobId: string,
    reason?: string
  ): Promise<CentralTextbookGenerationJob> {
    this.assertEditorialAdmin(actor);
    const updated = await this.textbookRepo.requestJobCancellation(actor, jobId, reason);
    if (!updated) {
      throw new CentralTextbookError('NOT_FOUND', `Generation job ${jobId} not found.`);
    }
    this.observability.record(
      {
        eventCategory: 'generation',
        eventName: 'generation_cancelled',
        status: 'cancelled',
        jobId: updated.id,
        textbookId: updated.textbookId,
        metadata: { reason: reason || 'Cancelled by Super Admin operator' }
      },
      actor
    );
    return updated;
  }

  async generateTextbookOutline(
    actor: VerifiedTenantPrincipal,
    input: {
      subjectIdOrCode: string;
      classGrade: string;
      curriculumVersionId?: string;
      authorName?: string;
      publisherName?: string;
      academicYear?: string;
      idempotencyKey?: string;
      maxAttempts?: number;
      isTestGeneration?: boolean;
      candidateRules?: TextbookPolicyRulesPayload;
      topicIdsFilter?: string[];
      correlationId?: string;
      parentJobId?: string;
    }
  ): Promise<{
    textbook: CentralTextbookDetail;
    job: CentralTextbookGenerationJob;
    resolvedPolicy?: ResolvedEffectiveTextbookPolicy | null;
    resolvedContextId?: string | null;
  }> {
    this.assertEditorialAdmin(actor);
    const startedAt = Date.now();
    const correlationId = input.correlationId || crypto.randomUUID();

    if (input.idempotencyKey?.trim()) {
      const existingJob = await this.textbookRepo.findGenerationJobByIdempotencyKey(actor, input.idempotencyKey.trim());
      if (existingJob && existingJob.status === 'completed' && existingJob.textbookId) {
        const existingBook = await this.textbookRepo.getTextbookById(actor, existingJob.textbookId);
        if (existingBook) {
          return { textbook: existingBook, job: existingJob };
        }
      }
    }

    // Strict Gate 1: Curriculum MUST be both editorially approved AND published.
    let curriculumPayload;
    try {
      curriculumPayload = await this.curriculumPort.getSubjectForApprovedPublishedCurriculum(
        actor,
        input.subjectIdOrCode,
        {
          versionId: input.curriculumVersionId,
          classGrade: input.classGrade
        }
      );
    } catch (err: unknown) {
      throw new CentralTextbookError(
        'VALIDATION_ERROR',
        redactSensitiveErrorText((err instanceof Error ? err.message : String(err)) || 'Approved/published curriculum validation failed.')
      );
    }

    const { subject, grade: gradeRecord, competencies } = curriculumPayload;
    let topicsForGrade = curriculumPayload.topicsForGrade;
    if (input.topicIdsFilter && input.topicIdsFilter.length > 0) {
      const wanted = new Set(input.topicIdsFilter);
      topicsForGrade = topicsForGrade.filter(t => wanted.has(t.id));
    }
    if (!topicsForGrade || topicsForGrade.length === 0) {
      throw new CentralTextbookError(
        'VALIDATION_ERROR',
        `Cannot generate textbook: zero approved NERDC topics matched for ${subject.name} (${gradeRecord.name}).`
      );
    }

    const curriculumIndex = buildCurriculumRelationshipIndex(topicsForGrade);

    // Strict Gate 2: Resolve Super Admin Policy Hierarchy (Global -> Class -> Subject-Class)
    const resolvedPolicy = await this.resolvePolicyForScope(actor, {
      educationLevelId: subject.educationLevelId,
      educationLevelName: subject.educationLevelCode || subject.educationLevelId,
      classGradeId: gradeRecord.id,
      classGradeName: gradeRecord.name,
      subjectId: subject.id,
      subjectName: subject.name,
      curriculumVersionId: subject.curriculumVersionId,
      academicSession: input.academicYear,
      candidateSubjectRules: input.candidateRules
    });

    const compiledSystemInstruction = resolvedPolicy
      ? compileDynamicGeminiTextbookInstructions(
          resolvedPolicy,
          input.isTestGeneration ? 'test_generation' : 'outline'
        )
      : undefined;

    const curriculumSnapshotChecksum = buildCurriculumSnapshotChecksum({
      subject,
      classGrade: gradeRecord.name,
      topics: topicsForGrade,
      competencies
    });

    const execMeta = this.aiAdapter.getExecutionMetadata?.() ?? {
      model: 'gemini-4-hydrogen',
      promptVersion: 'nerdc-textbook-gemini-v4.0',
      generationConfig: {}
    };

    const persistedPolicyVersionIds = resolvedPolicy
      ? resolvedPolicy.policyVersionIds.filter(id => id !== 'candidate-preview-version')
      : [];

    let job = await this.textbookRepo.createGenerationJob(actor, {
      curriculumVersionId: subject.curriculumVersionId,
      subjectId: subject.id,
      classGradeName: gradeRecord.name,
      jobType: 'outline',
      maxAttempts: input.maxAttempts ?? 3,
      idempotencyKey: input.idempotencyKey || null,
      geminiModel: execMeta.model,
      promptVersion: execMeta.promptVersion,
      generationConfig: {
        ...execMeta.generationConfig,
        ...(resolvedPolicy ? { policyResolutionChecksum: resolvedPolicy.resolutionChecksum } : {})
      },
      isTestGeneration: Boolean(input.isTestGeneration),
      policyVersionIds: persistedPolicyVersionIds,
      payload: {
        subjectIdOrCode: input.subjectIdOrCode,
        classGrade: gradeRecord.name,
        authorName: input.authorName || null,
        academicYear: input.academicYear || '',
        isTestGeneration: Boolean(input.isTestGeneration),
        correlationId
      }
    });

    this.observability.record(
      {
        eventCategory: 'generation',
        eventName: 'generation_requested',
        status: 'started',
        correlationId,
        jobId: job.id,
        modelId: execMeta.model,
        metadata: {
          jobType: 'outline',
          subjectId: subject.id,
          classGrade: gradeRecord.name,
          topicCount: topicsForGrade.length
        }
      },
      actor
    );

    const maxAttempts = job.maxAttempts;
    let lastErr: Error | undefined;
    let lastClassification: ClassifiedGenerationFailure | undefined;
    let outline: GeneratedOutlinePayload | undefined;
    let outlineIntegrity: ReturnType<typeof validateAndGroundOutlineChapters> | undefined;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      await this.checkCancelledOrThrow(actor, input.parentJobId || job.id);

      job = await this.textbookRepo.updateGenerationJob(actor, job.id, {
        status: 'running',
        attemptCount: attempt,
        progressPercent: 25,
        currentStep: `Generating policy-governed outline (attempt ${attempt}/${maxAttempts})`,
        lastError: null,
        checkpointData: {
          curriculumValidatedAt: new Date().toISOString(),
          curriculumVersionId: subject.curriculumVersionId,
          curriculumSnapshotChecksum,
          topicCount: topicsForGrade.length,
          geminiModel: execMeta.model,
          policyResolutionChecksum: resolvedPolicy?.resolutionChecksum || null
        }
      });

      try {
        const candidate = await this.aiAdapter.generateOutline({
          actor,
          subject,
          classGrade: gradeRecord.name,
          topics: topicsForGrade,
          competencies,
          resolvedPolicy: resolvedPolicy || undefined,
          compiledSystemInstruction,
          correlationId
        });
        if (!candidate || !Array.isArray(candidate.chapters) || candidate.chapters.length === 0) {
          throw new Error('Generated outline contained zero chapters.');
        }

        const integrity = validateAndGroundOutlineChapters(candidate.chapters, curriculumIndex);
        const groundedChapterCount = integrity.normalizedChapters.filter(c => c.topicIds.length > 0).length;
        if (groundedChapterCount === 0) {
          throw new CentralTextbookError(
            'VALIDATION_ERROR',
            `Outline failed curriculum integrity validation: zero chapters referenced valid approved topic IDs (fabricated topics: ${integrity.fabricatedTopicIds.join(', ') || 'none'}).`
          );
        }

        outline = candidate;
        outlineIntegrity = integrity;
        this.recordAiProvenanceEvent(actor, 'outline_ai_generated', candidate.provenance, {
          correlationId,
          jobId: job.id
        });
        await this.persistProvenanceSafely(actor, job.id, candidate.provenance, {
          correlationId
        });
        break;
      } catch (err: unknown) {
        const classified = classifyGenerationFailure(err);
        lastClassification = classified;
        lastErr = err instanceof Error ? err : new Error(classified.safeMessage);
        const willRetry = classified.retryable && attempt < maxAttempts;

        await this.textbookRepo.updateGenerationJob(actor, job.id, {
          status: classified.failureClass === 'cancelled'
            ? 'cancelled'
            : willRetry
              ? 'paused_for_recovery'
              : 'failed',
          lastError: classified.safeMessage,
          currentStep: classified.failureClass === 'cancelled'
            ? 'Outline generation cancelled by operator'
            : willRetry
              ? `Attempt ${attempt} failed (${classified.failureClass}); preparing backoff retry`
              : `Outline generation failed permanently (${classified.failureClass}) after ${attempt} attempt(s)`,
          completed: !willRetry
        });
        await this.persistProvenanceSafely(actor, job.id, undefined, {
          correlationId,
          failureClass: classified.failureClass
        });

        this.observability.record(
          {
            eventCategory: 'generation',
            eventName: willRetry ? 'outline_retry_scheduled' : 'outline_failed',
            status: classified.failureClass === 'cancelled' ? 'cancelled' : willRetry ? 'retried' : 'failed',
            correlationId,
            jobId: job.id,
            modelId: execMeta.model,
            metadata: {
              attempt,
              maxAttempts,
              failureClass: classified.failureClass,
              error: classified.safeMessage
            }
          },
          actor
        );

        if (!willRetry) {
          break;
        }
        await sleep(computeBackoffDelayMs(attempt, classified.failureClass, this.retryBaseDelayMs));
      }
    }

    if (!outline || !outlineIntegrity) {
      throw new CentralTextbookError(
        lastClassification?.failureClass === 'cancelled' ? 'CONFLICT' : 'VALIDATION_ERROR',
        `Textbook outline generation failed: ${redactSensitiveErrorText(lastErr?.message || 'Unknown error')}`
      );
    }

    const prefix = input.isTestGeneration ? 'tb-test' : 'tb';
    const textbookId = `${prefix}-${subject.code.toLowerCase().replace(/[^a-z0-9]+/g, '')}-${gradeRecord.code.toLowerCase()}-${Date.now()}`;

    // Keep strictly grounded chapters that carry valid authoritative topicIds and owning objectiveIds
    const groundedChapters = outlineIntegrity.normalizedChapters
      .filter(ch => ch.topicIds.length > 0)
      .map((ch, idx) => ({
        id: `${textbookId}-ch-${ch.chapterNumber || idx + 1}`,
        chapterNumber: ch.chapterNumber || idx + 1,
        title: (ch.title || `Chapter ${idx + 1}`).trim(),
        summary: (ch.summary || '').trim(),
        introductoryExplanation: (ch.introductoryExplanation || ch.summary || '').trim(),
        topicIds: ch.topicIds,
        learningObjectiveIds: ch.learningObjectiveIds,
        learningObjectives: ch.learningObjectives
      }));

    // Strictly persisted as 'draft' with 'pending' editorial approval — NEVER 'published'.
    const textbook = await this.textbookRepo.createTextbookDraft(actor, {
      id: textbookId,
      frameworkId: subject.frameworkId,
      curriculumVersionId: subject.curriculumVersionId,
      educationLevelId: subject.educationLevelId,
      subjectId: subject.id,
      classGradeId: gradeRecord.id,
      classGradeName: gradeRecord.name,
      subjectName: subject.name,
      title: (outline.title || `${subject.name} for ${gradeRecord.name}`).trim(),
      description: (outline.description || `Curriculum-aligned draft textbook for ${subject.name} (${gradeRecord.name}).`).trim(),
      academicYear: outline.academicYear || input.academicYear || '',
      publisher: {
        id: 'pub-central-editorial',
        name: input.publisherName || 'Curriculum Server Central Press'
      },
      author: {
        id: 'auth-central-ai-team',
        fullName: input.authorName || 'Curriculum Server Academic AI & Editorial Board',
        affiliation: 'Central Textbook Directorate'
      },
      provenanceKind: 'ai_generated',
      geminiModel: outline.provenance?.modelId || execMeta.model,
      promptVersion: outline.provenance?.promptVersion || execMeta.promptVersion,
      generationConfig: {
        ...execMeta.generationConfig,
        ...(resolvedPolicy ? { policyResolutionChecksum: resolvedPolicy.resolutionChecksum } : {})
      },
      isTestGeneration: Boolean(input.isTestGeneration),
      policyVersionIds: persistedPolicyVersionIds,
      chapters: groundedChapters
    });

    let resolvedContextId: string | null = null;
    if (this.governanceRepo && resolvedPolicy && compiledSystemInstruction) {
      const ctx = await this.governanceRepo.saveResolvedGenerationContext(actor, {
        generationJobId: job.id,
        textbookId,
        resolvedPolicy: {
          ...resolvedPolicy,
          sourcePolicies: {
            ...resolvedPolicy.sourcePolicies,
            subjectClass:
              resolvedPolicy.sourcePolicies.subjectClass?.versionId === 'candidate-preview-version'
                ? null
                : resolvedPolicy.sourcePolicies.subjectClass
          }
        },
        compiledSystemInstruction,
        curriculumSnapshotChecksum,
        isTestGeneration: Boolean(input.isTestGeneration)
      });
      resolvedContextId = ctx.id;
    }

    await this.coverageService.recomputeAndPersistCoverage(actor, textbookId);
    const completedBook = await this.textbookRepo.getTextbookById(actor, textbookId);
    const durationMs = Date.now() - startedAt;

    job = await this.textbookRepo.updateGenerationJob(actor, job.id, {
      textbookId,
      status: 'completed',
      progressPercent: 100,
      currentStep: input.isTestGeneration
        ? 'Controlled test outline persisted awaiting sample chapter generation and QA evaluation.'
        : 'Draft outline persisted awaiting section generation and editorial review.',
      checkpointData: {
        textbookId,
        chapterCount: groundedChapters.length,
        publicationStatus: 'draft',
        resolvedContextId,
        curriculumIntegrity: {
          fabricatedTopicIdsFiltered: outlineIntegrity.fabricatedTopicIds,
          fabricatedObjectiveIdsFiltered: outlineIntegrity.fabricatedObjectiveIds,
          wrongChapterObjectiveIdsFiltered: outlineIntegrity.wrongChapterObjectiveIds,
          uncoveredTopicIds: outlineIntegrity.uncoveredTopicIds
        }
      },
      completed: true
    });
    await this.persistProvenanceSafely(actor, job.id, outline.provenance, {
      correlationId,
      durationMs
    });

    this.observability.record(
      {
        eventCategory: 'generation',
        eventName: 'outline_completed',
        status: 'succeeded',
        correlationId,
        jobId: job.id,
        textbookId,
        modelId: outline.provenance?.modelId || execMeta.model,
        durationMs,
        metadata: {
          chapterCount: groundedChapters.length,
          fabricatedTopicIdsFiltered: outlineIntegrity.fabricatedTopicIds.length,
          wrongChapterObjectiveIdsFiltered: outlineIntegrity.wrongChapterObjectiveIds.length
        }
      },
      actor
    );

    return { textbook: completedBook || textbook, job, resolvedPolicy, resolvedContextId };
  }

  async generateChapterContent(
    actor: VerifiedTenantPrincipal,
    input: {
      textbookId: string;
      chapterId: string;
      idempotencyKey?: string;
      maxAttempts?: number;
      remediationGuidance?: string;
      candidateRules?: TextbookPolicyRulesPayload;
      correlationId?: string;
      parentJobId?: string;
    }
  ): Promise<{
    chapter: CentralTextbookChapterRecord;
    job: CentralTextbookGenerationJob;
    qaReport?: IndependentTextbookQaReport;
  }> {
    this.assertEditorialAdmin(actor);
    const startedAt = Date.now();
    const correlationId = input.correlationId || crypto.randomUUID();

    const textbook = await this.textbookRepo.getTextbookById(actor, input.textbookId);
    if (!textbook) {
      throw new CentralTextbookError('NOT_FOUND', `Textbook ${input.textbookId} not found.`);
    }
    const chapter = textbook.chapters.find(c => c.id === input.chapterId);
    if (!chapter) {
      throw new CentralTextbookError('NOT_FOUND', `Chapter ${input.chapterId} not found on textbook ${input.textbookId}.`);
    }

    if (input.idempotencyKey?.trim()) {
      const existingJob = await this.textbookRepo.findGenerationJobByIdempotencyKey(actor, input.idempotencyKey.trim());
      if (existingJob && existingJob.status === 'completed') {
        const refreshed = await this.textbookRepo.getTextbookById(actor, input.textbookId);
        const existingChapter = refreshed?.chapters.find(c => c.id === input.chapterId);
        if (existingChapter && existingChapter.sections.length > 0) {
          return { chapter: existingChapter, job: existingJob };
        }
      }
    }

    // Strict Curriculum Retrieval: NEVER silently swallow curriculum lookup failures when chapter has topicIds!
    let allGradeTopics: CurriculumTopicRecord[] = [];
    let chapterTopics: CurriculumTopicRecord[] = [];
    try {
      const curriculumData = await this.curriculumPort.getSubjectForApprovedPublishedCurriculum(
        actor,
        textbook.subjectId,
        { versionId: textbook.curriculumVersionId, classGrade: textbook.classGradeName }
      );
      allGradeTopics = curriculumData.topicsForGrade || [];
      chapterTopics = allGradeTopics.filter(
        t => chapter.topicIds.includes(t.id) || chapter.topicIds.length === 0
      );
    } catch (err: unknown) {
      if (chapter.topicIds.length > 0) {
        throw new CentralTextbookError(
          'VALIDATION_ERROR',
          `Cannot generate Chapter ${chapter.chapterNumber}: authoritative curriculum retrieval failed (${redactSensitiveErrorText(err instanceof Error ? err.message : String(err))}).`
        );
      }
      allGradeTopics = [];
      chapterTopics = [];
    }

    const curriculumIndex = buildCurriculumRelationshipIndex(allGradeTopics);

    const resolvedPolicy = await this.resolvePolicyForScope(actor, {
      educationLevelId: textbook.educationLevelId,
      educationLevelName: textbook.educationLevelId,
      classGradeId: textbook.classGradeId,
      classGradeName: textbook.classGradeName,
      subjectId: textbook.subjectId,
      subjectName: textbook.subjectName,
      curriculumVersionId: textbook.curriculumVersionId,
      academicSession: textbook.academicYear,
      candidateSubjectRules: input.candidateRules
    });

    const compiledSystemInstruction = resolvedPolicy
      ? compileDynamicGeminiTextbookInstructions(
          resolvedPolicy,
          input.remediationGuidance ? 'section_correction' : 'chapter_sections'
        )
      : undefined;

    const execMeta = this.aiAdapter.getExecutionMetadata?.() ?? {
      model: 'gemini-4-hydrogen',
      promptVersion: 'nerdc-textbook-gemini-v4.0',
      generationConfig: {}
    };

    const persistedPolicyVersionIds = resolvedPolicy
      ? resolvedPolicy.policyVersionIds.filter(id => id !== 'candidate-preview-version')
      : [];

    let job = await this.textbookRepo.createGenerationJob(actor, {
      textbookId: textbook.id,
      curriculumVersionId: textbook.curriculumVersionId,
      subjectId: textbook.subjectId,
      classGradeName: textbook.classGradeName,
      jobType: input.remediationGuidance ? 'remediation' : 'chapter_content',
      maxAttempts: input.maxAttempts ?? 3,
      idempotencyKey: input.idempotencyKey || null,
      geminiModel: execMeta.model,
      promptVersion: execMeta.promptVersion,
      generationConfig: execMeta.generationConfig,
      isTestGeneration: Boolean(textbook.isTestGeneration),
      policyVersionIds: persistedPolicyVersionIds,
      payload: {
        chapterId: chapter.id,
        chapterNumber: chapter.chapterNumber,
        remediationGuidance: input.remediationGuidance || null,
        correlationId
      }
    });

    let generated: GeneratedChapterSectionsPayload | undefined;
    let lastErr: Error | undefined;
    let lastClassification: ClassifiedGenerationFailure | undefined;

    for (let attempt = 1; attempt <= job.maxAttempts; attempt += 1) {
      await this.checkCancelledOrThrow(actor, input.parentJobId || job.id);

      job = await this.textbookRepo.updateGenerationJob(actor, job.id, {
        status: 'running',
        attemptCount: attempt,
        progressPercent: 40,
        currentStep: `Generating governed sections for Chapter ${chapter.chapterNumber} (attempt ${attempt}/${job.maxAttempts})`,
        lastError: null
      });
      try {
        const res = await this.aiAdapter.generateChapterSections({
          actor,
          textbook,
          subjectName: textbook.subjectName,
          classGrade: textbook.classGradeName,
          curriculumVersionId: textbook.curriculumVersionId,
          chapter,
          topics: chapterTopics,
          resolvedPolicy: resolvedPolicy || undefined,
          compiledSystemInstruction,
          remediationGuidance: input.remediationGuidance,
          correlationId
        });
        if (!res || !Array.isArray(res.sections) || res.sections.length === 0) {
          throw new Error('Generated chapter response contained zero sections.');
        }
        generated = res;
        this.recordAiProvenanceEvent(actor, 'chapter_ai_generated', res.provenance, {
          correlationId,
          jobId: job.id,
          textbookId: textbook.id,
          chapterId: chapter.id
        });
        await this.persistProvenanceSafely(actor, job.id, res.provenance, {
          correlationId
        });
        break;
      } catch (err: unknown) {
        const classified = classifyGenerationFailure(err);
        lastClassification = classified;
        lastErr = err instanceof Error ? err : new Error(classified.safeMessage);
        const willRetry = classified.retryable && attempt < job.maxAttempts;

        await this.textbookRepo.updateGenerationJob(actor, job.id, {
          status: classified.failureClass === 'cancelled'
            ? 'cancelled'
            : willRetry
              ? 'paused_for_recovery'
              : 'failed',
          lastError: classified.safeMessage,
          currentStep: classified.failureClass === 'cancelled'
            ? `Chapter ${chapter.chapterNumber} generation cancelled`
            : willRetry
              ? `Retrying Chapter ${chapter.chapterNumber} (${classified.failureClass})`
              : `Chapter ${chapter.chapterNumber} failed (${classified.failureClass})`,
          completed: !willRetry
        });
        await this.persistProvenanceSafely(actor, job.id, undefined, {
          correlationId,
          failureClass: classified.failureClass
        });

        this.observability.record(
          {
            eventCategory: 'generation',
            eventName: willRetry ? 'chapter_retry_scheduled' : 'chapter_failed',
            status: classified.failureClass === 'cancelled' ? 'cancelled' : willRetry ? 'retried' : 'failed',
            correlationId,
            jobId: job.id,
            textbookId: textbook.id,
            chapterId: chapter.id,
            modelId: execMeta.model,
            metadata: {
              attempt,
              maxAttempts: job.maxAttempts,
              failureClass: classified.failureClass,
              error: classified.safeMessage
            }
          },
          actor
        );

        if (!willRetry) {
          break;
        }
        await sleep(computeBackoffDelayMs(attempt, classified.failureClass, this.retryBaseDelayMs));
      }
    }

    if (!generated) {
      throw new CentralTextbookError(
        lastClassification?.failureClass === 'cancelled' ? 'CONFLICT' : 'VALIDATION_ERROR',
        `Chapter content generation failed: ${redactSensitiveErrorText(lastErr?.message || 'Unknown error')}`
      );
    }

    const preparedSections = generated.sections.map((sec, idx) => ({
      id: `${chapter.id}-sec-${sec.sectionNumber || idx + 1}`,
      sectionNumber: sec.sectionNumber || idx + 1,
      title: (sec.title || `Section ${idx + 1}`).trim(),
      topicIds: sec.topicIds,
      learningObjectiveIds: sec.learningObjectiveIds,
      contentMarkdown: sec.contentMarkdown || '',
      examples: sec.examples || [],
      workedSolutions: sec.workedSolutions || [],
      practicalActivities: sec.practicalActivities || [],
      instructionalTables: sec.instructionalTables || [],
      illustrationSpecs: sec.illustrationSpecs || [],
      keyVocabulary: sec.keyVocabulary || [],
      commonMisconceptions: sec.commonMisconceptions || []
    }));

    // Authoritative Curriculum Integrity Mapping (NEVER uses `topicId: chapter.topicIds[0] || null`)
    const mappingResolution = resolveVerifiedSectionObjectiveMappings(
      chapter,
      preparedSections,
      curriculumIndex
    );

    const updatedChapter = await this.textbookRepo.saveChapterSections(
      actor,
      textbook.id,
      chapter.id,
      preparedSections.map(sec => ({
        id: sec.id,
        sectionNumber: sec.sectionNumber,
        title: sec.title,
        contentMarkdown: sec.contentMarkdown,
        examples: sec.examples,
        workedSolutions: sec.workedSolutions,
        practicalActivities: (sec.practicalActivities || []).map(act => ({
          title: act.title || 'Practical Activity',
          objective: act.objective || act.instructions || 'Apply section concept practically',
          equipmentNeeded: act.equipmentNeeded || act.materials || [],
          safetyPrecautions: act.safetyPrecautions || [],
          procedureSteps: act.procedureSteps || (act.instructions ? [act.instructions] : []),
          expectedObservations: act.expectedObservations || act.expectedOutcome || ''
        })),
        instructionalTables: sec.instructionalTables,
        illustrationSpecs: sec.illustrationSpecs,
        keyVocabulary: sec.keyVocabulary,
        commonMisconceptions: sec.commonMisconceptions,
        objectiveMappings: mappingResolution.mappings
          .filter(m => m.sectionId === sec.id)
          .map(m => ({
            topicId: m.topicId,
            learningObjectiveId: m.learningObjectiveId,
            mappingStrength: m.mappingStrength
          }))
      })),
      {
        chapterSummary: generated.chapterSummary,
        revisionExercises: generated.revisionExercises,
        citations: generated.citations,
        classGradeName: textbook.classGradeName,
        geminiModel: generated.provenance?.modelId || execMeta.model,
        promptVersion: generated.provenance?.promptVersion || execMeta.promptVersion
      }
    );

    await this.coverageService.recomputeAndPersistCoverage(actor, textbook.id);
    const refreshedBook = await this.textbookRepo.getTextbookById(actor, textbook.id);
    let qaReport: IndependentTextbookQaReport | undefined;

    if (refreshedBook) {
      if (this.governanceRepo) {
        const illustrations = await this.governanceRepo.getIllustrationsForTextbook(actor, textbook.id);
        // Chapter-Level QA Mode: evaluates ONLY this chapter without falsely flagging other chapters!
        const evaluated = this.qaEngine.evaluate({
          textbook: refreshedBook,
          requiredTopics: chapterTopics.length > 0 ? chapterTopics : allGradeTopics,
          allCurriculumTopics: allGradeTopics,
          evaluationMode: 'chapter',
          targetChapterId: chapter.id,
          resolvedPolicy,
          governedIllustrations: illustrations,
          validatedBy: actor.email || actor.userId || 'independent_textbook_qa_engine'
        });
        qaReport = await this.governanceRepo.saveIndependentQaReport(actor, evaluated);
        this.observability.record(
          {
            eventCategory: 'qa',
            eventName: 'chapter_qa_evaluated',
            status: evaluated.overallPassed ? 'succeeded' : 'failed',
            correlationId,
            jobId: job.id,
            textbookId: textbook.id,
            chapterId: chapter.id,
            metadata: {
              evaluationMode: 'chapter',
              weightedScore: evaluated.weightedScore,
              qaDecision: evaluated.qaDecision,
              criticalFailureCount: evaluated.criticalFailures.length
            }
          },
          actor
        );
      } else {
        const validation = this.legacyValidator.validate(refreshedBook, chapterTopics);
        await this.textbookRepo.saveValidationReport(actor, {
          textbookId: textbook.id,
          curriculumVersionId: textbook.curriculumVersionId,
          overallPassed: validation.overallPassed,
          readinessScore: validation.readinessScore,
          findings: validation.findings,
          summary: validation.summary
        });
      }
    }

    const durationMs = Date.now() - startedAt;
    job = await this.textbookRepo.updateGenerationJob(actor, job.id, {
      status: 'completed',
      progressPercent: 100,
      currentStep: qaReport
        ? `Chapter ${chapter.chapterNumber} saved; Chapter QA: ${qaReport.weightedScore}/100 (${qaReport.qaDecision}).`
        : `Chapter ${chapter.chapterNumber} sections validated and saved for editorial review.`,
      checkpointData: {
        chapterId: chapter.id,
        sectionsCount: updatedChapter.sections.length,
        verifiedMappingsCount: mappingResolution.mappings.length,
        fabricatedObjectiveIdsRejected: mappingResolution.fabricatedObjectiveIds,
        wrongChapterObjectiveIdsRejected: mappingResolution.wrongChapterObjectiveIds,
        unattributedChapterObjectiveIds: mappingResolution.unattributedChapterObjectiveIds,
        qaEvaluationMode: 'chapter',
        qaDecision: qaReport?.qaDecision || null,
        qaScore: qaReport?.weightedScore ?? null
      },
      completed: true
    });
    await this.persistProvenanceSafely(actor, job.id, generated.provenance, {
      correlationId,
      durationMs
    });

    this.observability.record(
      {
        eventCategory: 'generation',
        eventName: 'chapter_generated',
        status: 'succeeded',
        correlationId,
        jobId: job.id,
        textbookId: textbook.id,
        chapterId: chapter.id,
        modelId: generated.provenance?.modelId || execMeta.model,
        durationMs,
        metadata: {
          sectionsCount: updatedChapter.sections.length,
          verifiedMappingsCount: mappingResolution.mappings.length
        }
      },
      actor
    );

    return { chapter: updatedChapter, job, qaReport };
  }

  /**
   * Targeted section/chapter remediation without regenerating the entire textbook.
   */
  async regenerateChapterWithRemediation(
    actor: VerifiedTenantPrincipal,
    input: {
      textbookId: string;
      chapterId: string;
      remediationGuidance: string;
    }
  ): Promise<{
    chapter: CentralTextbookChapterRecord;
    job: CentralTextbookGenerationJob;
    qaReport?: IndependentTextbookQaReport;
  }> {
    this.assertEditorialAdmin(actor);
    if (!input.remediationGuidance?.trim()) {
      throw new CentralTextbookError('VALIDATION_ERROR', 'remediationGuidance is required for targeted regeneration.');
    }
    return this.generateChapterContent(actor, {
      textbookId: input.textbookId,
      chapterId: input.chapterId,
      remediationGuidance: input.remediationGuidance.trim()
    });
  }

  /**
   * Super Admin Controlled Test Generation:
   * Generates a sample outline + first chapter against real NERDC topics using either active or candidate policy rules,
   * evaluates it with the independent 7-dimension QA engine, and marks it isTestGeneration=true so it can NEVER be published.
   */
  async runControlledTestGeneration(
    actor: VerifiedTenantPrincipal,
    input: {
      subjectIdOrCode: string;
      classGrade: string;
      curriculumVersionId?: string;
      academicSession?: string;
      topicIdsFilter?: string[];
      candidateRules?: TextbookPolicyRulesPayload;
    }
  ): Promise<{
    textbook: CentralTextbookDetail;
    resolvedPolicy: ResolvedEffectiveTextbookPolicy;
    compiledSystemInstruction: string;
    qaReport: IndependentTextbookQaReport;
    jobs: CentralTextbookGenerationJob[];
  }> {
    this.assertEditorialAdmin(actor);
    const outlineResult = await this.generateTextbookOutline(actor, {
      subjectIdOrCode: input.subjectIdOrCode,
      classGrade: input.classGrade,
      curriculumVersionId: input.curriculumVersionId,
      academicYear: input.academicSession,
      isTestGeneration: true,
      candidateRules: input.candidateRules,
      topicIdsFilter: input.topicIdsFilter
    });

    const jobs: CentralTextbookGenerationJob[] = [outlineResult.job];
    const firstChapter = outlineResult.textbook.chapters[0];
    let qaReport: IndependentTextbookQaReport | undefined;

    if (firstChapter) {
      const chResult = await this.generateChapterContent(actor, {
        textbookId: outlineResult.textbook.id,
        chapterId: firstChapter.id,
        candidateRules: input.candidateRules
      });
      jobs.push(chResult.job);
      qaReport = chResult.qaReport;
    }

    const finalBook = (await this.textbookRepo.getTextbookById(actor, outlineResult.textbook.id)) || outlineResult.textbook;
    const resolvedPolicy = outlineResult.resolvedPolicy!;
    const compiledSystemInstruction = compileDynamicGeminiTextbookInstructions(resolvedPolicy, 'test_generation');

    if (!qaReport) {
      qaReport = this.qaEngine.evaluate({
        textbook: finalBook,
        requiredTopics: [],
        evaluationMode: 'chapter',
        targetChapterId: firstChapter?.id,
        resolvedPolicy,
        validatedBy: actor.email || actor.userId || 'independent_textbook_qa_engine'
      });
    }

    if (this.governanceRepo) {
      await this.governanceRepo.recordGovernanceAuditLog(actor, {
        eventType: 'controlled_test_generation_completed',
        entityType: 'central_textbook',
        entityId: finalBook.id,
        summary: `Controlled test generation for ${finalBook.subjectName} (${finalBook.classGradeName}): QA ${qaReport.weightedScore}/100 (${qaReport.qaDecision})`,
        payload: {
          resolutionChecksum: resolvedPolicy.resolutionChecksum,
          qaDecision: qaReport.qaDecision,
          weightedScore: qaReport.weightedScore,
          usedCandidateRules: Boolean(input.candidateRules)
        }
      });
    }

    return {
      textbook: finalBook,
      resolvedPolicy,
      compiledSystemInstruction,
      qaReport,
      jobs
    };
  }

  /**
   * Full Textbook Generation Lifecycle with:
   * - Checkpoint restoration & resume (`resumeTextbookId`) skipping already-completed chapters
   * - Partial-failure resilience (completed chapters remain persisted; failed chapters are recorded for targeted retry)
   * - Safe cancellation checks between chapters
   * - Whole-Textbook QA run after all chapters finish
   * - Guaranteed non-auto-publishing (`publicationStatus === 'draft'`)
   */
  async generateFullTextbook(
    actor: VerifiedTenantPrincipal,
    input: {
      subjectIdOrCode: string;
      classGrade: string;
      curriculumVersionId?: string;
      authorName?: string;
      publisherName?: string;
      academicYear?: string;
      idempotencyKey?: string;
      resumeTextbookId?: string;
      forceRegenerate?: boolean;
      continueOnChapterFailure?: boolean;
      parentJobId?: string;
      correlationId?: string;
      onProgress?: (progress: {
        textbookId: string;
        progressPercent: number;
        currentStep: string;
        checkpointData: Record<string, unknown>;
      }) => Promise<void>;
    }
  ): Promise<{
    textbook: CentralTextbookDetail;
    jobs: CentralTextbookGenerationJob[];
    wholeTextbookQaReport?: IndependentTextbookQaReport;
    completionReport: FullTextbookCompletionReport;
  }> {
    this.assertEditorialAdmin(actor);
    const startedAt = Date.now();
    const correlationId = input.correlationId || crypto.randomUUID();
    const jobs: CentralTextbookGenerationJob[] = [];

    let textbook: CentralTextbookDetail | undefined;
    if (input.resumeTextbookId) {
      textbook = await this.textbookRepo.getTextbookById(actor, input.resumeTextbookId);
      if (!textbook) {
        throw new CentralTextbookError('NOT_FOUND', `Resume target textbook ${input.resumeTextbookId} not found.`);
      }
    } else {
      const outlineRes = await this.generateTextbookOutline(actor, {
        ...input,
        correlationId,
        parentJobId: input.parentJobId
      });
      textbook = outlineRes.textbook;
      jobs.push(outlineRes.job);
    }

    const totalChapters = textbook.chapters.length;
    const completedChapterIds: string[] = [];
    const skippedChapterIds: string[] = [];
    const failedChapters: FullTextbookCompletionReport['failedChapters'] = [];
    let cancelled = false;

    if (input.onProgress) {
      await input.onProgress({
        textbookId: textbook.id,
        progressPercent: 15,
        currentStep: `Outline ready (${totalChapters} chapter(s)); starting chapter generation`,
        checkpointData: {
          textbookId: textbook.id,
          totalChapters,
          completedChapterIds,
          skippedChapterIds,
          failedChapters
        }
      });
    }

    for (let i = 0; i < textbook.chapters.length; i += 1) {
      const ch = textbook.chapters[i];

      if (input.parentJobId && typeof this.textbookRepo.isJobCancellationRequested === 'function') {
        const isCancelled = await this.textbookRepo.isJobCancellationRequested(actor, input.parentJobId);
        if (isCancelled) {
          cancelled = true;
          break;
        }
      }

      // Checkpoint restoration: skip already-completed chapters that already have persisted sections
      if (!input.forceRegenerate && ch.sections && ch.sections.length > 0) {
        skippedChapterIds.push(ch.id);
        completedChapterIds.push(ch.id);
        continue;
      }

      try {
        const { job: chJob } = await this.generateChapterContent(actor, {
          textbookId: textbook.id,
          chapterId: ch.id,
          idempotencyKey: input.idempotencyKey ? `${input.idempotencyKey}:ch-${ch.chapterNumber}` : undefined,
          correlationId,
          parentJobId: input.parentJobId
        });
        jobs.push(chJob);
        completedChapterIds.push(ch.id);
      } catch (err: unknown) {
        const classified = classifyGenerationFailure(err);
        if (classified.failureClass === 'cancelled') {
          cancelled = true;
          break;
        }
        failedChapters.push({
          chapterId: ch.id,
          chapterNumber: ch.chapterNumber,
          title: ch.title,
          error: classified.safeMessage,
          failureClass: classified.failureClass
        });

        if (!input.continueOnChapterFailure) {
          // Persist progress before surfacing partial failure while preserving all already-completed chapters
          if (input.onProgress) {
            await input.onProgress({
              textbookId: textbook.id,
              progressPercent: Math.min(90, 15 + Math.round(((i + 1) / Math.max(1, totalChapters)) * 75)),
              currentStep: `Chapter ${ch.chapterNumber} failed (${classified.failureClass}); ${completedChapterIds.length}/${totalChapters} chapter(s) preserved`,
              checkpointData: {
                textbookId: textbook.id,
                totalChapters,
                completedChapterIds,
                skippedChapterIds,
                failedChapters
              }
            });
          }
          break;
        }
      }

      if (input.onProgress) {
        const pct = Math.min(90, 15 + Math.round(((i + 1) / Math.max(1, totalChapters)) * 75));
        await input.onProgress({
          textbookId: textbook.id,
          progressPercent: pct,
          currentStep: `Processed Chapter ${ch.chapterNumber}/${totalChapters} (${completedChapterIds.length} completed, ${failedChapters.length} failed)`,
          checkpointData: {
            textbookId: textbook.id,
            totalChapters,
            completedChapterIds,
            skippedChapterIds,
            failedChapters
          }
        });
      }
    }

    const coverage = await this.coverageService.recomputeAndPersistCoverage(actor, textbook.id);
    const finalBook = (await this.textbookRepo.getTextbookById(actor, textbook.id)) || textbook;

    // Whole-Textbook QA runs once all chapters are complete and job was not cancelled
    let wholeTextbookQaReport: IndependentTextbookQaReport | undefined;
    if (!cancelled && failedChapters.length === 0 && this.governanceRepo) {
      let allGradeTopics: CurriculumTopicRecord[] = [];
      try {
        const curriculumData = await this.curriculumPort.getSubjectForApprovedPublishedCurriculum(
          actor,
          finalBook.subjectId,
          { versionId: finalBook.curriculumVersionId, classGrade: finalBook.classGradeName }
        );
        allGradeTopics = curriculumData.topicsForGrade || [];
      } catch (err) {
        const safeMsg = err instanceof Error ? err.message : String(err);
        this.observability.record(
          {
            eventCategory: 'qa',
            eventName: 'whole_textbook_qa_curriculum_retrieval_failed',
            status: 'failed',
            textbookId: finalBook.id,
            metadata: { errorMessage: safeMsg }
          },
          actor
        );
        throw new CentralTextbookError(
          'GENERATION_FAILED',
          `Whole-textbook QA cannot proceed because authoritative curriculum topics could not be retrieved for textbook ${finalBook.id}: ${safeMsg}`
        );
      }

      const resolvedCtx = await this.governanceRepo.getLatestResolvedContextForTextbook(actor, finalBook.id);
      const illustrations = await this.governanceRepo.getIllustrationsForTextbook(actor, finalBook.id);
      const evaluated = this.qaEngine.evaluate({
        textbook: finalBook,
        requiredTopics: allGradeTopics,
        allCurriculumTopics: allGradeTopics,
        evaluationMode: 'whole_textbook',
        resolvedPolicy: resolvedCtx?.resolvedPolicy || null,
        governedIllustrations: illustrations,
        validatedBy: actor.email || actor.userId || 'independent_textbook_qa_engine'
      });
      wholeTextbookQaReport = await this.governanceRepo.saveIndependentQaReport(
        actor,
        evaluated,
        resolvedCtx?.id || null
      );

      this.observability.record(
        {
          eventCategory: 'qa',
          eventName: 'whole_textbook_qa_evaluated',
          status: evaluated.overallPassed ? 'succeeded' : 'failed',
          correlationId,
          jobId: input.parentJobId || null,
          textbookId: finalBook.id,
          metadata: {
            evaluationMode: 'whole_textbook',
            weightedScore: evaluated.weightedScore,
            qaDecision: evaluated.qaDecision,
            criticalFailureCount: evaluated.criticalFailures.length
          }
        },
        actor
      );
    }

    const durationMs = Date.now() - startedAt;
    const finalStatus: FullTextbookCompletionReport['status'] = cancelled
      ? 'cancelled'
      : failedChapters.length > 0
        ? 'partial_failure'
        : 'completed';

    const completionReport: FullTextbookCompletionReport = {
      textbookId: finalBook.id,
      status: finalStatus,
      totalChapters,
      completedChapterIds,
      skippedChapterIds,
      failedChapters,
      wholeTextbookQaDecision: wholeTextbookQaReport?.qaDecision || null,
      wholeTextbookQaScore: wholeTextbookQaReport?.weightedScore ?? null,
      coveragePercentage: coverage.coveragePercentage,
      publicationStatus: finalBook.publicationStatus,
      durationMs
    };

    this.observability.record(
      {
        eventCategory: 'generation',
        eventName: finalStatus === 'completed' ? 'generation_completed' : `generation_${finalStatus}`,
        status: finalStatus === 'completed' ? 'succeeded' : finalStatus === 'cancelled' ? 'cancelled' : 'failed',
        correlationId,
        jobId: input.parentJobId || null,
        textbookId: finalBook.id,
        durationMs,
        metadata: {
          totalChapters,
          completedChapters: completedChapterIds.length,
          skippedChapters: skippedChapterIds.length,
          failedChapters: failedChapters.length,
          coveragePercentage: coverage.coveragePercentage,
          wholeTextbookQaDecision: wholeTextbookQaReport?.qaDecision || null
        }
      },
      actor
    );

    if (finalStatus === 'partial_failure' && !input.continueOnChapterFailure) {
      const err = new CentralTextbookError(
        'VALIDATION_ERROR',
        `Full textbook generation paused after partial failure (${completedChapterIds.length}/${totalChapters} chapters saved; failed: ${failedChapters.map(f => `Ch.${f.chapterNumber}`).join(', ')}).`
      );
      (err as unknown as { completionReport?: FullTextbookCompletionReport }).completionReport = completionReport;
      throw err;
    }

    return {
      textbook: (await this.textbookRepo.getTextbookById(actor, finalBook.id)) || finalBook,
      jobs,
      wholeTextbookQaReport,
      completionReport
    };
  }

  /**
   * Executes a durable queued job claimed by the PostgreSQL-backed TextbookGenerationJobWorker.
   */
  async executeQueuedJob(
    actor: VerifiedTenantPrincipal,
    job: CentralTextbookGenerationJob
  ): Promise<{
    textbookId: string | null;
    checkpointData: Record<string, unknown>;
    summaryStep: string;
    status: 'completed' | 'cancelled';
  }> {
    this.assertEditorialAdmin(actor);
    const correlationId =
      job.correlationId ||
      (typeof job.payload.correlationId === 'string' ? job.payload.correlationId : crypto.randomUUID());

    if (job.jobType === 'full_textbook') {
      const resumeTextbookId =
        job.textbookId ||
        (typeof job.checkpointData.textbookId === 'string' ? job.checkpointData.textbookId : undefined) ||
        (typeof job.payload.resumeTextbookId === 'string' ? job.payload.resumeTextbookId : undefined);

      const res = await this.generateFullTextbook(actor, {
        subjectIdOrCode: String(job.payload.subjectIdOrCode || job.subjectId),
        classGrade: String(job.payload.classGrade || job.classGradeName),
        curriculumVersionId:
          typeof job.payload.curriculumVersionId === 'string'
            ? job.payload.curriculumVersionId
            : job.curriculumVersionId,
        authorName: typeof job.payload.authorName === 'string' ? job.payload.authorName : undefined,
        publisherName: typeof job.payload.publisherName === 'string' ? job.payload.publisherName : undefined,
        academicYear: typeof job.payload.academicYear === 'string' ? job.payload.academicYear : undefined,
        resumeTextbookId,
        continueOnChapterFailure: false,
        parentJobId: job.id,
        correlationId,
        onProgress: async progress => {
          await this.textbookRepo.updateGenerationJob(actor, job.id, {
            textbookId: progress.textbookId,
            status: 'running',
            progressPercent: progress.progressPercent,
            currentStep: progress.currentStep,
            checkpointData: progress.checkpointData
          });
        }
      });

      return {
        textbookId: res.textbook.id,
        checkpointData: {
          ...res.completionReport
        },
        summaryStep:
          res.completionReport.status === 'cancelled'
            ? `Cancelled after ${res.completionReport.completedChapterIds.length}/${res.completionReport.totalChapters} chapter(s)`
            : `Completed ${res.completionReport.completedChapterIds.length}/${res.completionReport.totalChapters} chapter(s); Whole-Textbook QA: ${res.completionReport.wholeTextbookQaDecision || 'pending'}`,
        status: res.completionReport.status === 'cancelled' ? 'cancelled' : 'completed'
      };
    }

    if (job.jobType === 'outline') {
      const res = await this.generateTextbookOutline(actor, {
        subjectIdOrCode: String(job.payload.subjectIdOrCode || job.subjectId),
        classGrade: String(job.payload.classGrade || job.classGradeName),
        curriculumVersionId: job.curriculumVersionId,
        authorName: typeof job.payload.authorName === 'string' ? job.payload.authorName : undefined,
        isTestGeneration: Boolean(job.isTestGeneration || job.payload.isTestGeneration),
        maxAttempts: job.maxAttempts,
        correlationId,
        parentJobId: job.id
      });
      return {
        textbookId: res.textbook.id,
        checkpointData: { textbookId: res.textbook.id, chapterCount: res.textbook.chapters.length },
        summaryStep: 'Draft outline completed awaiting section generation.',
        status: 'completed'
      };
    }

    if (
      (job.jobType === 'chapter_content' || job.jobType === 'remediation') &&
      job.textbookId &&
      job.payload.chapterId
    ) {
      const res = await this.generateChapterContent(actor, {
        textbookId: job.textbookId,
        chapterId: String(job.payload.chapterId),
        remediationGuidance:
          typeof job.payload.remediationGuidance === 'string'
            ? job.payload.remediationGuidance
            : undefined,
        maxAttempts: job.maxAttempts,
        correlationId,
        parentJobId: job.id
      });
      return {
        textbookId: job.textbookId,
        checkpointData: {
          textbookId: job.textbookId,
          chapterId: res.chapter.id,
          sectionsCount: res.chapter.sections.length,
          qaDecision: res.qaReport?.qaDecision || null
        },
        summaryStep: `Chapter ${res.chapter.chapterNumber} completed.`,
        status: 'completed'
      };
    }

    throw new CentralTextbookError('VALIDATION_ERROR', `Unsupported queued job type: ${job.jobType}`);
  }

  async retryJob(
    actor: VerifiedTenantPrincipal,
    jobId: string
  ): Promise<CentralTextbookGenerationJob | { job: CentralTextbookGenerationJob; result: unknown }> {
    this.assertEditorialAdmin(actor);
    const existing = await this.textbookRepo.getGenerationJob(actor, jobId);
    if (!existing) {
      throw new CentralTextbookError('NOT_FOUND', `Generation job ${jobId} not found.`);
    }
    if (existing.status === 'completed') {
      return existing;
    }

    if (existing.jobType === 'full_textbook') {
      const resumeTextbookId =
        existing.textbookId ||
        (typeof existing.checkpointData.textbookId === 'string' ? existing.checkpointData.textbookId : undefined);
      const result = await this.generateFullTextbook(actor, {
        subjectIdOrCode: String(existing.payload.subjectIdOrCode || existing.subjectId),
        classGrade: String(existing.payload.classGrade || existing.classGradeName),
        curriculumVersionId: existing.curriculumVersionId,
        authorName: typeof existing.payload.authorName === 'string' ? existing.payload.authorName : undefined,
        publisherName: typeof existing.payload.publisherName === 'string' ? existing.payload.publisherName : undefined,
        academicYear: typeof existing.payload.academicYear === 'string' ? existing.payload.academicYear : undefined,
        resumeTextbookId
      });
      const updated = await this.textbookRepo.updateGenerationJob(actor, existing.id, {
        textbookId: result.textbook.id,
        status: 'completed',
        progressPercent: 100,
        currentStep: `Recovered and completed (${result.completionReport.completedChapterIds.length}/${result.completionReport.totalChapters} chapters).`,
        checkpointData: { ...result.completionReport },
        completed: true,
        allowAdminRecovery: true
      });
      return { job: updated, result: result.textbook };
    }

    if (existing.jobType === 'outline') {
      const result = await this.generateTextbookOutline(actor, {
        subjectIdOrCode: String(existing.payload.subjectIdOrCode || existing.subjectId),
        classGrade: String(existing.payload.classGrade || existing.classGradeName),
        curriculumVersionId: existing.curriculumVersionId,
        authorName: typeof existing.payload.authorName === 'string' ? existing.payload.authorName : undefined,
        isTestGeneration: Boolean(existing.isTestGeneration || existing.payload.isTestGeneration),
        maxAttempts: existing.maxAttempts
      });
      return { job: result.job, result: result.textbook };
    }

    if (
      (existing.jobType === 'chapter_content' || existing.jobType === 'remediation') &&
      existing.textbookId &&
      existing.payload.chapterId
    ) {
      const result = await this.generateChapterContent(actor, {
        textbookId: existing.textbookId,
        chapterId: String(existing.payload.chapterId),
        remediationGuidance:
          typeof existing.payload.remediationGuidance === 'string'
            ? existing.payload.remediationGuidance
            : undefined,
        maxAttempts: existing.maxAttempts
      });
      return { job: result.job, result: result.chapter };
    }

    throw new CentralTextbookError('VALIDATION_ERROR', `Job ${jobId} cannot be automatically retried.`);
  }

  async recoverInterruptedJobs(actor: VerifiedTenantPrincipal): Promise<CentralTextbookGenerationJob[]> {
    this.assertEditorialAdmin(actor);
    return this.textbookRepo.markInterruptedJobsForRecovery(actor);
  }
}
