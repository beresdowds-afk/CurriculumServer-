import type {
  CurriculumCompetencyRecord,
  CurriculumSubjectDetail,
  CurriculumTopicRecord
} from '../curriculum/centralCurriculumTypes';
import {
  createVerifiedTenantPrincipal,
  type VerifiedTenantPrincipal
} from '../db/tenantContext';
import { CentralAiGatewayService } from '../ai/gatewayService';
import {
  ALLOWED_GEMINI_MODELS,
  resolveGeminiRuntimeConfig
} from '../ai/modelConfig';
import { AiGatewayError, type AiProviderAdapter } from '../ai/types';
import { CentralTextbookError } from './centralTextbookRepository';
import type { ResolvedEffectiveTextbookPolicy } from '../../packages/shared-types/src/textbookGovernance';
import type { LanguageMetadataContext } from '../../packages/shared-types/src/multilingualCurriculum';
import type {
  CentralTextbookChapterRecord,
  CentralTextbookDetail,
  InstructionalTableSpec,
  RevisionExerciseSpec,
  SectionIllustrationSpec
} from './centralTextbookTypes';

export interface GeminiTextbookProvenance {
  providerId: string;
  modelId: string;
  authMode: string;
  promptVersion: string;
  requestId: string;
  correlationId?: string | null;
  attemptCount: number;
  latencyMs: number;
  usage: {
    promptTokens: number | null;
    outputTokens: number | null;
    totalTokens: number | null;
  };
  estimatedCostUsd: number | null;
  generatedAt: string;
}

export interface GeneratedOutlinePayload {
  title: string;
  description: string;
  academicYear?: string;
  chapters: Array<{
    chapterNumber: number;
    title: string;
    summary: string;
    introductoryExplanation?: string;
    topicIds: string[];
    learningObjectiveIds: string[];
    learningObjectives: string[];
  }>;
  provenance?: GeminiTextbookProvenance;
}

export interface GeneratedChapterSectionsPayload {
  chapterSummary?: string;
  revisionExercises?: RevisionExerciseSpec[];
  citations?: Array<{
    citationKey: string;
    authorOrSource: string;
    title: string;
    publicationYear?: string;
  }>;
  sections: Array<{
    sectionNumber: number;
    title: string;
    topicIds?: string[];
    learningObjectiveIds?: string[];
    contentMarkdown: string;
    examples?: Array<{ title: string; problem: string; solution: string }>;
    workedSolutions?: string[];
    practicalActivities?: Array<{
      title: string;
      objective?: string;
      instructions?: string;
      materials?: string[];
      equipmentNeeded?: string[];
      safetyPrecautions?: string[];
      procedureSteps?: string[];
      expectedOutcome?: string;
      expectedObservations?: string;
    }>;
    instructionalTables?: InstructionalTableSpec[];
    illustrationSpecs?: SectionIllustrationSpec[];
    keyVocabulary?: Array<{ term: string; definition: string }>;
    commonMisconceptions?: string[];
  }>;
  provenance?: GeminiTextbookProvenance;
}

export interface GenerateOutlineAdapterInput {
  actor?: VerifiedTenantPrincipal;
  subject: CurriculumSubjectDetail;
  classGrade: string;
  topics: CurriculumTopicRecord[];
  competencies?: CurriculumCompetencyRecord[];
  resolvedPolicy?: ResolvedEffectiveTextbookPolicy;
  compiledSystemInstruction?: string;
  governedSystemInstruction?: string;
  languageContext?: LanguageMetadataContext;
  correlationId?: string;
}

export interface GenerateChapterSectionsAdapterInput {
  actor?: VerifiedTenantPrincipal;
  textbook?: CentralTextbookDetail;
  subjectName?: string;
  classGrade?: string;
  curriculumVersionId?: string;
  chapter: Pick<
    CentralTextbookChapterRecord,
    'chapterNumber' | 'title' | 'summary' | 'learningObjectives'
  > & {
    id?: string;
    topicIds?: string[];
    learningObjectiveIds?: string[];
  };
  topics: CurriculumTopicRecord[];
  resolvedPolicy?: ResolvedEffectiveTextbookPolicy;
  compiledSystemInstruction?: string;
  governedSystemInstruction?: string;
  remediationGuidance?: string;
  languageContext?: LanguageMetadataContext;
  correlationId?: string;
}

export interface TextbookAiAdapter {
  getExecutionMetadata?: () => {
    model: string;
    promptVersion: string;
    generationConfig: Record<string, unknown>;
  };
  verifyConfiguredModelSupport?: () => ModelSupportVerificationResult;
  generateOutline(input: GenerateOutlineAdapterInput): Promise<GeneratedOutlinePayload>;
  generateChapterSections(input: GenerateChapterSectionsAdapterInput): Promise<GeneratedChapterSectionsPayload>;
}

export interface GeneratedOutlineWithProvenance extends GeneratedOutlinePayload {
  provenance?: GeminiTextbookProvenance;
}

export interface GeneratedChapterSectionsWithProvenance extends GeneratedChapterSectionsPayload {
  provenance?: GeminiTextbookProvenance;
}

export interface ModelSupportVerificationResult {
  supported: boolean;
  configuredModel: string;
  fallbackModel: string;
  allowedModels: readonly string[];
  reason?: string;
}

const DEFAULT_MODEL = 'gemini-4-hydrogen';
const MAX_SCHEMA_REPAIR_ATTEMPTS = 1;

export function redactSensitiveErrorText(message: string): string {
  return String(message || '')
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED_API_KEY]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED_TOKEN]')
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, 'postgresql://[REDACTED_DSN]')
    .replace(/(?:password|secret|token|api[_-]?key)\s*[:=]\s*[^\s,;'"}\]]+/gi, '[REDACTED_SECRET]');
}

function estimateTokenCostUsd(
  modelId: string,
  promptTokens: number | null,
  outputTokens: number | null
): number | null {
  if (promptTokens === null && outputTokens === null) return null;
  const p = promptTokens ?? 0;
  const o = outputTokens ?? 0;
  // Conservative indicative USD per 1M tokens for observability estimation
  const isProTier = /pro|argon|carbon/i.test(modelId);
  const inputRatePerM = isProTier ? 1.25 : 0.15;
  const outputRatePerM = isProTier ? 5.0 : 0.60;
  return Number(((p / 1_000_000) * inputRatePerM + (o / 1_000_000) * outputRatePerM).toFixed(6));
}


/**
 * Operational Gemini Textbook Adapter — routes 100% of outline and chapter generation calls
 * through the centralized AI Gateway (`CentralAiGatewayService`) with:
 * - Zero direct `@google/genai` SDK bypasses
 * - Centrally validated model configuration (`verifyConfiguredModelSupport`)
 * - Full provenance capture (provider, model, authMode, promptVersion, tokens, latency, cost)
 * - Bounded structured-output repair pass on malformed JSON
 * - Strict secret redaction on all errors
 */
export class GeminiTextbookOperationalAdapter implements TextbookAiAdapter {
  private readonly model: string;
  private readonly promptVersion: string;
  private readonly gateway: CentralAiGatewayService;

  constructor(
    optionsOrGateway?:
      | CentralAiGatewayService
      | AiProviderAdapter
      | {
          apiKey?: string;
          model?: string;
          promptVersion?: string;
          gateway?: CentralAiGatewayService;
        }
  ) {
    const isGatewayInstance =
      optionsOrGateway instanceof CentralAiGatewayService ||
      (Boolean(optionsOrGateway) &&
        typeof (optionsOrGateway as CentralAiGatewayService).execute === 'function');
    const isProviderAdapter =
      !isGatewayInstance &&
      Boolean(optionsOrGateway) &&
      typeof (optionsOrGateway as AiProviderAdapter).generate === 'function';

    const options = isGatewayInstance
      ? { gateway: optionsOrGateway as CentralAiGatewayService }
      : isProviderAdapter
        ? { gateway: new CentralAiGatewayService({ provider: optionsOrGateway as AiProviderAdapter }) }
        : (optionsOrGateway as { apiKey?: string; model?: string; promptVersion?: string; gateway?: CentralAiGatewayService } | undefined);

    this.model = options?.model || process.env.CENTRAL_TEXTBOOK_GEMINI_MODEL || resolveGeminiRuntimeConfig().defaultModels.standard || DEFAULT_MODEL;
    this.promptVersion = options?.promptVersion || 'nerdc-textbook-gemini-v4.0';
    this.gateway = options?.gateway || new CentralAiGatewayService();
  }

  getExecutionMetadata(): { model: string; promptVersion: string; generationConfig: Record<string, unknown> } {
    return {
      model: this.model,
      promptVersion: this.promptVersion,
      generationConfig: {
        temperature: 0.25,
        responseMimeType: 'application/json',
        gatewayRoute: 'CentralAiGatewayService:/api/ai/v1/CENTRAL_TEXTBOOK_GENERATION',
        schemaRepairMaxAttempts: MAX_SCHEMA_REPAIR_ATTEMPTS
      }
    };
  }

  getModelMetadata(): { geminiModel: string; promptVersion: string; generationConfig: Record<string, unknown> } {
    const meta = this.getExecutionMetadata();
    return {
      geminiModel: meta.model,
      promptVersion: meta.promptVersion,
      generationConfig: meta.generationConfig
    };
  }

  verifyConfiguredModelSupport(): ModelSupportVerificationResult {
    const allowed = Array.from(ALLOWED_GEMINI_MODELS);
    const supported = ALLOWED_GEMINI_MODELS.has(this.model);
    return {
      supported,
      configuredModel: this.model,
      fallbackModel: DEFAULT_MODEL,
      allowedModels: allowed,
      ...(supported
        ? {}
        : {
            reason: `Configured textbook model "${this.model}" is not in centrally allowed Gemini model registry (${allowed.join(', ')}).`
          })
    };
  }

  private assertModelSupported(): void {
    const verification = this.verifyConfiguredModelSupport();
    if (!verification.supported) {
      throw new CentralTextbookError(
        'VALIDATION_ERROR',
        verification.reason || `Unsupported textbook Gemini model "${this.model}".`
      );
    }
  }

  private buildGatewayCaller(actor?: VerifiedTenantPrincipal) {
    const resolvedPrincipal =
      actor ||
      createVerifiedTenantPrincipal({
        valid: true,
        context: {
          tenantId: 'platform-control-plane',
          role: 'super_admin',
          email: 'central-editorial@curriculumserver.ng',
          userId: 'platform-textbook-adapter',
          appId: 'curriculum-server',
          schoolName: 'Curriculum Server Central Editorial',
          subscriptionTier: 'enterprise',
          status: 'ACTIVE',
          databaseName: 'curriculum_platform',
          storageNamespace: '/central-textbooks',
          issuer: 'curriculum-server-control-plane',
          audience: 'curriculum-server',
          issuedAt: Math.floor(Date.now() / 1000),
          expiresAt: Math.floor(Date.now() / 1000) + 300,
          tokenSignature: 'internal-platform-control-plane',
          permissions: ['ai.textbook.generate', 'textbooks.generate']
        }
      });
    return {
      callerType: 'platform_admin' as const,
      userId: resolvedPrincipal.userId || 'platform-textbook-adapter',
      email: resolvedPrincipal.email || 'central-editorial@curriculumserver.ng',
      role: resolvedPrincipal.role || 'super_admin',
      tenantId: null,
      applicationInstanceId: null,
      verifiedPrincipal: resolvedPrincipal,
      permissions: ['ai.textbook.generate', 'textbooks.generate']
    };
  }

  private mapGatewayError(err: unknown): never {
    if (err instanceof CentralTextbookError) throw err;
    if (err instanceof AiGatewayError) {
      const safeMessage = redactSensitiveErrorText(err.message);
      if (err.code === 'PROVIDER_UNAVAILABLE' || err.code === 'VALIDATION_ERROR') {
        throw new CentralTextbookError('VALIDATION_ERROR', safeMessage);
      }
      if (err.code === 'FORBIDDEN' || err.code === 'UNAUTHENTICATED') {
        throw new CentralTextbookError('FORBIDDEN', safeMessage);
      }
      if (err.code === 'RATE_LIMIT_EXCEEDED' || err.code === 'QUOTA_EXCEEDED' || err.code === 'CONCURRENCY_LIMIT_EXCEEDED') {
        const rateErr = new CentralTextbookError('GENERATION_FAILED', `RATE_LIMITED: ${safeMessage}`);
        (rateErr as unknown as { statusCode?: number; failureClass?: string }).statusCode = 429;
        (rateErr as unknown as { failureClass?: string }).failureClass = 'rate_limit';
        throw rateErr;
      }
      if (err.code === 'PROVIDER_TIMEOUT') {
        const timeoutErr = new CentralTextbookError('GENERATION_FAILED', `UPSTREAM_TIMEOUT: ${safeMessage}`);
        (timeoutErr as unknown as { statusCode?: number; failureClass?: string }).statusCode = 504;
        (timeoutErr as unknown as { failureClass?: string }).failureClass = 'timeout';
        throw timeoutErr;
      }
      throw new CentralTextbookError('GENERATION_FAILED', safeMessage);
    }
    throw new CentralTextbookError(
      'GENERATION_FAILED',
      redactSensitiveErrorText(err instanceof Error ? err.message : String(err))
    );
  }

  private buildProvenance(
    result: Awaited<ReturnType<CentralAiGatewayService['execute']>>,
    correlationId?: string | null
  ): GeminiTextbookProvenance {
    const modelId = result.routing.modelId || this.model;
    const outputTokens = result.usage.candidatesTokens ?? null;
    const estimatedCostUsd =
      result.usage.estimatedCostUsd ??
      estimateTokenCostUsd(modelId, result.usage.promptTokens, outputTokens);
    return {
      providerId: 'google_gemini_via_ai_gateway',
      modelId,
      authMode: result.routing.authMode,
      promptVersion: this.promptVersion,
      requestId: result.requestId,
      correlationId: correlationId || result.correlationId || null,
      attemptCount: result.routing.attemptCount,
      latencyMs: result.routing.latencyMs,
      usage: {
        promptTokens: result.usage.promptTokens,
        outputTokens,
        totalTokens: result.usage.totalTokens
      },
      estimatedCostUsd,
      generatedAt: result.timestamp || new Date().toISOString()
    };
  }

  async generateOutline(input: GenerateOutlineAdapterInput): Promise<GeneratedOutlineWithProvenance> {
    this.assertModelSupported();
    const groundedTopics = input.topics.map(t => ({
      topicId: t.id,
      term: t.term,
      week: t.week,
      title: t.title,
      subtopics: t.subtopics.map(s => s.title),
      objectives: t.objectives.map(o => ({ id: o.id, description: o.description }))
    }));

    const governedInstruction = input.compiledSystemInstruction || input.governedSystemInstruction;
    const basePayload = {
      subjectName: input.subject.name,
      subjectCode: input.subject.code,
      educationLevelCode: input.subject.educationLevelCode,
      classGrade: input.classGrade,
      versionTitle: input.subject.version.title,
      versionTag: input.subject.version.versionTag,
      curriculumVersionId: input.subject.version.id,
      isOfficialVerified: input.subject.version.isOfficialVerified,
      topics: groundedTopics,
      competencies: (input.competencies || []).slice(0, 20).map(c => ({
        code: c.competencyCode,
        type: c.competencyType,
        title: c.title
      })),
      governedSystemInstruction: governedInstruction
    };

    let lastErr: unknown;
    for (let repairAttempt = 0; repairAttempt <= MAX_SCHEMA_REPAIR_ATTEMPTS; repairAttempt += 1) {
      try {
        const result = await this.gateway.execute<Record<string, unknown>>({
          caller: this.buildGatewayCaller(input.actor),
          envelope: {
            applicationId: 'CURRICULUM_SERVER',
            capability: 'TEXTBOOK_GENERATION',
            taskType: 'textbook_outline',
            correlationId: input.correlationId,
            ...(input.languageContext ? { languageContext: input.languageContext } : {}),
            payload:
              repairAttempt === 0
                ? {
                    ...basePayload,
                    ...(input.languageContext ? { languageContext: input.languageContext } : {})
                  }
                : {
                    ...basePayload,
                    ...(input.languageContext ? { languageContext: input.languageContext } : {}),
                    governedSystemInstruction: `${basePayload.governedSystemInstruction || ''}\nREPAIR DIRECTIVE: Prior output failed strict JSON schema validation. Return ONLY valid JSON matching the exact outline schema with non-empty chapters, valid topicIds, and valid learningObjectiveIds from the supplied payload.`.trim()
                  }
          },
          headerCorrelationId: input.correlationId
        });

        const parsed = result.data as Record<string, unknown>;
        const chapters = Array.isArray(parsed.chapters)
          ? (parsed.chapters as Array<Record<string, unknown>>)
          : [];
        if (chapters.length === 0) {
          throw new AiGatewayError('INVALID_AI_RESPONSE', 'Gemini returned zero textbook outline chapters.', 502);
        }

        const provenance = this.buildProvenance(result, input.correlationId);
        return {
          title: String(parsed.title || `${input.classGrade} ${input.subject.name} Core Textbook`).trim(),
          description: String(parsed.description || `Curriculum-aligned ${input.subject.name} textbook for ${input.classGrade}.`).trim(),
          academicYear: parsed.academicYear ? String(parsed.academicYear) : undefined,
          chapters: chapters.map((ch, idx) => ({
            chapterNumber: Number(ch.chapterNumber || idx + 1),
            title: String(ch.title || `Chapter ${idx + 1}`).trim(),
            summary: String(ch.summary || '').trim(),
            introductoryExplanation: ch.introductoryExplanation ? String(ch.introductoryExplanation).trim() : '',
            topicIds: Array.isArray(ch.topicIds) ? ch.topicIds.map(String) : [],
            learningObjectiveIds: Array.isArray(ch.learningObjectiveIds) ? ch.learningObjectiveIds.map(String) : [],
            learningObjectives: Array.isArray(ch.learningObjectives) ? ch.learningObjectives.map(String) : []
          })),
          provenance
        };
      } catch (err) {
        lastErr = err;
        const isSchemaMalformed = err instanceof AiGatewayError && err.code === 'INVALID_AI_RESPONSE';
        if (!isSchemaMalformed || repairAttempt >= MAX_SCHEMA_REPAIR_ATTEMPTS) {
          this.mapGatewayError(err);
        }
      }
    }

    this.mapGatewayError(lastErr);
  }

  async generateChapterSections(
    input: GenerateChapterSectionsAdapterInput
  ): Promise<GeneratedChapterSectionsWithProvenance> {
    this.assertModelSupported();
    const subjectName = input.subjectName || input.textbook?.subjectName || 'Subject';
    const classGrade = input.classGrade || input.textbook?.classGradeName || 'Grade';
    const curriculumVersionId = input.curriculumVersionId || input.textbook?.curriculumVersionId || '';
    const governedInstruction = input.compiledSystemInstruction || input.governedSystemInstruction;

    const groundedTopics = input.topics.map(t => ({
      topicId: t.id,
      title: t.title,
      contentDetails: t.contentDetails,
      objectives: t.objectives.map(o => ({ id: o.id, description: o.description })),
      studentActivities: t.studentActivities,
      evaluationGuide: t.evaluationGuide,
      practicalWorkshopNotes: t.practicalWorkshopNotes
    }));

    const basePayload = {
      subjectName,
      classGrade,
      curriculumVersionId,
      chapterNumber: input.chapter.chapterNumber,
      chapterTitle: input.chapter.title,
      chapterSummary: input.chapter.summary,
      topicIds: input.chapter.topicIds || input.topics.map(t => t.id),
      learningObjectiveIds:
        input.chapter.learningObjectiveIds ||
        input.topics.flatMap(t => t.objectives.map(o => o.id)),
      learningObjectives: input.chapter.learningObjectives,
      topics: groundedTopics,
      governedSystemInstruction: governedInstruction,
      remediationGuidance: input.remediationGuidance
    };

    let lastErr: unknown;
    for (let repairAttempt = 0; repairAttempt <= MAX_SCHEMA_REPAIR_ATTEMPTS; repairAttempt += 1) {
      try {
        const result = await this.gateway.execute<Record<string, unknown>>({
          caller: this.buildGatewayCaller(input.actor),
          envelope: {
            applicationId: 'CURRICULUM_SERVER',
            capability: 'TEXTBOOK_GENERATION',
            taskType: 'textbook_chapter',
            correlationId: input.correlationId,
            ...(input.languageContext ? { languageContext: input.languageContext } : {}),
            payload:
              repairAttempt === 0
                ? {
                    ...basePayload,
                    ...(input.languageContext ? { languageContext: input.languageContext } : {})
                  }
                : {
                    ...basePayload,
                    ...(input.languageContext ? { languageContext: input.languageContext } : {}),
                    remediationGuidance: `${basePayload.remediationGuidance || ''}\nREPAIR DIRECTIVE: Prior output failed strict JSON schema validation. Return ONLY valid JSON with non-empty sections[], valid topicIds and learningObjectiveIds from the supplied payload, worked examples, practical activities, key vocabulary, and chapter revision exercises with answer guides.`.trim()
                  }
          },
          headerCorrelationId: input.correlationId
        });

        const parsed = result.data as Record<string, unknown>;
        const sections = Array.isArray(parsed.sections)
          ? (parsed.sections as Array<Record<string, unknown>>)
          : [];
        if (sections.length === 0) {
          throw new AiGatewayError('INVALID_AI_RESPONSE', 'Gemini returned zero chapter sections.', 502);
        }

        const provenance = this.buildProvenance(result, input.correlationId);
        return {
          chapterSummary: parsed.chapterSummary ? String(parsed.chapterSummary).trim() : undefined,
          revisionExercises: Array.isArray(parsed.revisionExercises)
            ? (parsed.revisionExercises as RevisionExerciseSpec[])
            : [],
          citations: Array.isArray(parsed.citations)
            ? (parsed.citations as Array<{ citationKey: string; authorOrSource: string; title: string; publicationYear?: string }>)
            : [],
          sections: sections.map((sec, idx) => ({
            sectionNumber: Number(sec.sectionNumber || idx + 1),
            title: String(sec.title || `Section ${idx + 1}`).trim(),
            topicIds: Array.isArray(sec.topicIds) ? sec.topicIds.map(String) : undefined,
            learningObjectiveIds: Array.isArray(sec.learningObjectiveIds) ? sec.learningObjectiveIds.map(String) : undefined,
            contentMarkdown: String(sec.contentMarkdown || '').trim(),
            examples: Array.isArray(sec.examples)
              ? (sec.examples as Array<{ title: string; problem: string; solution: string }>)
              : [],
            workedSolutions: Array.isArray(sec.workedSolutions) ? sec.workedSolutions.map(String) : [],
            practicalActivities: Array.isArray(sec.practicalActivities)
              ? (sec.practicalActivities as GeneratedChapterSectionsPayload['sections'][number]['practicalActivities'])
              : [],
            instructionalTables: Array.isArray(sec.instructionalTables)
              ? (sec.instructionalTables as InstructionalTableSpec[])
              : [],
            illustrationSpecs: Array.isArray(sec.illustrationSpecs)
              ? (sec.illustrationSpecs as SectionIllustrationSpec[])
              : [],
            keyVocabulary: Array.isArray(sec.keyVocabulary)
              ? (sec.keyVocabulary as Array<{ term: string; definition: string }>)
              : [],
            commonMisconceptions: Array.isArray(sec.commonMisconceptions)
              ? sec.commonMisconceptions.map(String)
              : []
          })),
          provenance
        };
      } catch (err) {
        lastErr = err;
        const isSchemaMalformed = err instanceof AiGatewayError && err.code === 'INVALID_AI_RESPONSE';
        if (!isSchemaMalformed || repairAttempt >= MAX_SCHEMA_REPAIR_ATTEMPTS) {
          this.mapGatewayError(err);
        }
      }
    }

    this.mapGatewayError(lastErr);
  }
}
