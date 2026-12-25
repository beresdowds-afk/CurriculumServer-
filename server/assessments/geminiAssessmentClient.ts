import crypto from 'node:crypto';
import { Type } from '@google/genai';
import type {
  AssessmentExamBodyStandard,
  SchoolAssessmentCategory,
  SchoolAssessmentQuestionType
} from '../../packages/shared-types/src/assessmentGeneration';
import {
  defaultGeminiCredentialProvider,
  GeminiImpersonationError,
  type ImpersonatedGeminiCredentialProvider
} from '../ai/impersonatedGeminiCredentials';
import {
  normalizeGeminiModelId,
  resolveGeminiRuntimeConfig,
  type GeminiRuntimeConfig
} from '../ai/modelConfig';
import {
  SchoolAssessmentError,
  type CandidateGeneratedQuestion,
  type GeminiGenerationCallMetadata,
  type TextbookGroundingPackage
} from './assessmentTypes';

export interface GeminiQuestionGenerationParams {
  grounding: TextbookGroundingPackage;
  schoolDisplayName?: string;
  assessmentCategory?: SchoolAssessmentCategory;
  examBodyStandard?: AssessmentExamBodyStandard;
  questionSpecs: Array<{
    questionType: SchoolAssessmentQuestionType;
    count: number;
    marksPerQuestion: number;
    difficulty?: 'Easy' | 'Medium' | 'Hard' | 'Balanced';
    cognitiveDemand?: string;
  }>;
  attemptNumber: number;
  avoidanceDirectives?: string[];
  additionalTeacherGuidance?: string;
  isVariableBatch?: boolean;
}

export interface GeminiQuestionGenerationResult {
  candidates: CandidateGeneratedQuestion[];
  instructions: string[];
  metadata: GeminiGenerationCallMetadata;
}

export interface GeminiAssessmentTransport {
  generateQuestionsJson(params: {
    runtimeConfig: GeminiRuntimeConfig;
    modelId: string;
    systemInstruction: string;
    userPrompt: string;
    responseSchema: Record<string, unknown>;
    timeoutMs: number;
  }): Promise<{
    rawText: string;
    promptTokens: number;
    candidatesTokens: number;
    totalTokens: number;
  }>;
  embedText?(params: {
    runtimeConfig: GeminiRuntimeConfig;
    modelId: string;
    text: string;
  }): Promise<number[] | null>;
}

const QUESTION_RESPONSE_SCHEMA: Record<string, unknown> = {
  type: Type.OBJECT,
  properties: {
    instructions: {
      type: Type.ARRAY,
      items: { type: Type.STRING }
    },
    questions: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          stem: { type: Type.STRING },
          questionType: { type: Type.STRING },
          topicId: { type: Type.STRING },
          chapterId: { type: Type.STRING },
          sectionId: { type: Type.STRING },
          learningObjectiveIds: {
            type: Type.ARRAY,
            items: { type: Type.STRING }
          },
          options: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                key: { type: Type.STRING },
                text: { type: Type.STRING }
              },
              required: ['key', 'text']
            }
          },
          correctAnswer: { type: Type.STRING },
          explanation: { type: Type.STRING },
          markingRubric: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                stepDescription: { type: Type.STRING },
                marksAwarded: { type: Type.NUMBER },
                keywords: {
                  type: Type.ARRAY,
                  items: { type: Type.STRING }
                }
              },
              required: ['stepDescription', 'marksAwarded']
            }
          },
          marks: { type: Type.INTEGER },
          difficulty: { type: Type.STRING },
          cognitiveDemand: { type: Type.STRING },
          diagramDescription: { type: Type.STRING },
          verificationExpression: { type: Type.STRING },
          expectedNumericAnswer: { type: Type.NUMBER }
        },
        required: [
          'stem',
          'questionType',
          'topicId',
          'chapterId',
          'sectionId',
          'learningObjectiveIds',
          'correctAnswer',
          'explanation',
          'marks',
          'difficulty',
          'cognitiveDemand'
        ]
      }
    }
  },
  required: ['questions']
};

function shouldOmitSamplingTemperature(modelId: string): boolean {
  const normalized = modelId.trim().toLowerCase();
  return /^gemini-4/.test(normalized) || normalized.startsWith('gemini-helium');
}

export function createDefaultGeminiAssessmentTransport(
  credentialProvider: ImpersonatedGeminiCredentialProvider = defaultGeminiCredentialProvider,
  getEnv: () => NodeJS.ProcessEnv = () => process.env
): GeminiAssessmentTransport {
  return {
    async generateQuestionsJson({ runtimeConfig, modelId, systemInstruction, userPrompt, responseSchema, timeoutMs }) {
      if (runtimeConfig.authMode === 'unconfigured') {
        throw new SchoolAssessmentError(
          'GEMINI_UNAVAILABLE',
          runtimeConfig.isProduction
            ? 'Production Gemini credentials require AI_IMPERSONATED_SERVICE_ACCOUNT (Vertex AI service-account impersonation). Mock generation and fallback auth are disabled.'
            : 'Server-side Gemini API credentials are not configured (set AI_IMPERSONATED_SERVICE_ACCOUNT or GEMINI_API_KEY in non-production). Mock generation is disabled.',
          503,
          { authMode: 'unconfigured' }
        );
      }

      let client;
      try {
        const resolved = await credentialProvider.getGenAiClient(getEnv());
        client = resolved.client;
      } catch (err) {
        if (err instanceof GeminiImpersonationError) {
          throw new SchoolAssessmentError('GEMINI_UNAVAILABLE', err.message, err.httpStatus, {
            modelId,
            impersonationErrorCode: err.code
          });
        }
        throw err;
      }

      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;

      try {
        const response = await Promise.race([
          client.models.generateContent({
            model: modelId,
            contents: userPrompt,
            config: {
              systemInstruction,
              // Per Gemini SDK contract: omit temperature/topP/topK on gemini-4-* and gemini-helium models
              ...(shouldOmitSamplingTemperature(modelId) ? {} : { temperature: 0.7 }),
              responseMimeType: 'application/json',
              responseSchema,
              abortSignal: controller.signal
            }
          }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              controller.abort();
              reject(
                new SchoolAssessmentError(
                  'GEMINI_GENERATION_FAILED',
                  `Gemini assessment generation timed out after ${timeoutMs}ms.`,
                  504,
                  { timeoutMs, modelId }
                )
              );
            }, timeoutMs);
          })
        ]);

        const rawText = (response.text || '').trim();
        if (!rawText) {
          throw new SchoolAssessmentError(
            'GEMINI_GENERATION_FAILED',
            'Gemini returned an empty response body for assessment generation.',
            502,
            { modelId }
          );
        }

        const meta = response.usageMetadata;
        const promptTokens = typeof meta?.promptTokenCount === 'number' ? meta.promptTokenCount : 0;
        const candidatesTokens = typeof meta?.candidatesTokenCount === 'number' ? meta.candidatesTokenCount : 0;
        const totalTokens =
          typeof meta?.totalTokenCount === 'number'
            ? meta.totalTokenCount
            : promptTokens + candidatesTokens;

        return {
          rawText,
          promptTokens,
          candidatesTokens,
          totalTokens
        };
      } catch (err) {
        if (err instanceof SchoolAssessmentError) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        if (/API_KEY_INVALID|UNAUTHENTICATED|PERMISSION_DENIED|serviceAccountTokenCreator|401|403/i.test(msg)) {
          throw new SchoolAssessmentError(
            'GEMINI_UNAVAILABLE',
            'Gemini authentication or permission error. Verify server-side Vertex AI impersonation credentials.',
            503,
            { modelId }
          );
        }
        throw new SchoolAssessmentError(
          'GEMINI_GENERATION_FAILED',
          `Gemini assessment generation failed: ${msg.slice(0, 260)}`,
          502,
          { modelId }
        );
      } finally {
        if (timer) clearTimeout(timer);
      }
    },

    async embedText({ runtimeConfig, modelId, text }) {
      if (runtimeConfig.authMode === 'unconfigured') return null;
      try {
        const { client } = await credentialProvider.getGenAiClient(getEnv());
        const result = await client.models.embedContent({
          model: modelId,
          contents: text
        });
        const values = result.embeddings?.[0]?.values;
        if (Array.isArray(values) && values.length > 0) {
          return values.map(v => Number(v));
        }
        return null;
      } catch {
        // Safe fallback to deterministic lexical-semantic vector (never fabricates questions)
        return null;
      }
    }
  };
}

function formatTextbookGroundingContext(grounding: TextbookGroundingPackage): string {
  const lines: string[] = [
    `CURRICULUM VERSION: ${grounding.curriculumVersionId}`,
    `EDUCATION LEVEL: ${grounding.educationLevel}`,
    `SUBJECT: ${grounding.subjectName} (id: ${grounding.subjectId})`,
    `CLASS / GRADE: ${grounding.classGradeName}`,
    `APPROVED TEXTBOOK: ${grounding.textbookTitle} (id: ${grounding.textbookId}, version: ${grounding.textbookVersion})`,
    '',
    'APPROVED TOPICS:'
  ];

  for (const t of grounding.topics) {
    lines.push(`- topicId="${t.id}" | title="${t.title}"${t.term ? ` | term="${t.term}"` : ''}`);
  }

  lines.push('', 'APPROVED LEARNING OBJECTIVES (use ONLY these exact IDs):');
  for (const lo of grounding.learningObjectives) {
    lines.push(`- objectiveId="${lo.id}" | topicId="${lo.topicId}" | bloom="${lo.bloomLevel}" | ${lo.description}`);
  }

  if (grounding.assessmentStandards.length > 0) {
    lines.push('', 'ASSESSMENT STANDARDS:');
    for (const s of grounding.assessmentStandards) {
      lines.push(`- ${s}`);
    }
  }

  lines.push('', 'APPROVED TEXTBOOK CHAPTERS & SECTIONS (ground EVERY question strictly here):');
  for (const ch of grounding.chapters) {
    lines.push(
      `[CHAPTER chapterId="${ch.chapterId}" #${ch.chapterNumber}] ${ch.title} — ${ch.summary}`
    );
    for (const sec of ch.sections) {
      lines.push(`  [SECTION sectionId="${sec.sectionId}" #${sec.sectionNumber}] ${sec.title}`);
      lines.push(`  Explanation: ${sec.contentMarkdown.slice(0, 1800)}`);
      if (sec.examples.length > 0) {
        lines.push(`  Worked Examples: ${JSON.stringify(sec.examples.slice(0, 3)).slice(0, 900)}`);
      }
      if (sec.workedSolutions.length > 0) {
        lines.push(`  Worked Solutions: ${JSON.stringify(sec.workedSolutions.slice(0, 2)).slice(0, 700)}`);
      }
      if (sec.practicalActivities.length > 0) {
        lines.push(`  Practical Activities: ${JSON.stringify(sec.practicalActivities.slice(0, 2)).slice(0, 700)}`);
      }
      if (sec.keyVocabulary.length > 0) {
        lines.push(`  Key Vocabulary: ${sec.keyVocabulary.join(', ')}`);
      }
      if (sec.commonMisconceptions.length > 0) {
        lines.push(`  Common Misconceptions (use for realistic distractors): ${sec.commonMisconceptions.join('; ')}`);
      }
    }
  }

  return lines.join('\n');
}

export class GeminiAssessmentClient {
  private readonly transport: GeminiAssessmentTransport;

  constructor(
    transport?: GeminiAssessmentTransport,
    private readonly getEnv: () => NodeJS.ProcessEnv = () => process.env,
    credentialProvider: ImpersonatedGeminiCredentialProvider = defaultGeminiCredentialProvider
  ) {
    this.transport =
      transport ?? createDefaultGeminiAssessmentTransport(credentialProvider, this.getEnv);
  }

  getAuthStatus(): { configured: boolean; authMode: string; defaultModel: string } {
    const cfg = resolveGeminiRuntimeConfig(this.getEnv());
    const env = this.getEnv();
    const model = normalizeGeminiModelId(
      env.GEMINI_ASSESSMENT_MODEL || cfg.defaultModels.standard,
      'gemini-4-hydrogen'
    );
    return {
      configured: cfg.authMode !== 'unconfigured',
      authMode: cfg.authMode,
      defaultModel: model
    };
  }

  async generateGroundedQuestions(
    params: GeminiQuestionGenerationParams
  ): Promise<GeminiQuestionGenerationResult> {
    const env = this.getEnv();
    const runtimeConfig = resolveGeminiRuntimeConfig(env);
    if (runtimeConfig.authMode === 'unconfigured') {
      throw new SchoolAssessmentError(
        'GEMINI_UNAVAILABLE',
        'Server-side Gemini API credentials are not configured. Configure GEMINI_API_KEY or Google Cloud Vertex AI ADC.',
        503,
        { authMode: 'unconfigured' }
      );
    }

    const modelId = normalizeGeminiModelId(
      env.GEMINI_ASSESSMENT_MODEL || runtimeConfig.defaultModels.standard,
      'gemini-4-hydrogen'
    );
    const promptNonce = crypto.randomBytes(16).toString('hex');
    const startedAt = Date.now();

    const specSummary = params.questionSpecs
      .map(
        s =>
          `- Generate ${s.count} "${s.questionType}" question(s), ${s.marksPerQuestion} mark(s) each, difficulty="${s.difficulty || 'Balanced'}", cognitiveDemand="${s.cognitiveDemand || 'Application'}"`
      )
      .join('\n');

    const examStandardNote = params.examBodyStandard
      ? `Align format, rigor, and command verbs with ${params.examBodyStandard} examination standards. NEVER claim these newly authored questions are historical or verified past ${params.examBodyStandard} questions.`
      : 'Align format and rigor with Nigerian NERDC curriculum assessment standards.';

    const systemInstruction = [
      'You are an authoritative Nigerian NERDC curriculum assessment author generating ORIGINAL, school-specific examination and test questions.',
      'STRICT GROUNDING RULES:',
      '1. Ground EVERY question exclusively in the APPROVED TEXTBOOK CONTENT provided below. Do not introduce concepts outside the provided chapters/sections.',
      '2. Every question MUST cite exact valid topicId, chapterId, sectionId, and learningObjectiveIds from the provided textbook package. NEVER invent IDs.',
      '3. Generate genuinely ORIGINAL problem scenarios, fresh numerical parameters, distinct contexts (Nigerian commerce, agriculture, science labs, civic life, engineering), and varied cognitive framing so this school receives an independent assessment distinct from every other school.',
      '4. For objective questions: supply exactly 4 options with keys A, B, C, D, ensure distractors reflect real student misconceptions (never placeholders), and set correctAnswer to the single matching key ("A", "B", "C", or "D").',
      '5. For true_false questions: set correctAnswer strictly to "True" or "False". For fill_in_the_gap questions: include "____" in the stem and set correctAnswer to the exact expected textbook term.',
      '6. For structured, theory, essay, short_answer, calculation, practical, diagram, and application questions: supply a step-by-step markingRubric whose marksAwarded sum EXACTLY equals marks.',
      '7. For numerical calculation questions: also populate verificationExpression (pure arithmetic expression like "(45 - 15) / 5") and expectedNumericAnswer so deterministic validation can confirm accuracy.',
      '8. Use standard Bloom cognitiveDemand levels (Remembering, Understanding, Applying, Analyzing, Evaluating, Creating) and NEVER claim an AI-generated question is a verified historical past question.',
      examStandardNote,
      'Return strictly valid JSON matching the requested schema.'
    ].join('\n');

    const avoidanceBlock =
      params.avoidanceDirectives && params.avoidanceDirectives.length > 0
        ? [
            '',
            'ORIGINALITY & ANTI-SIMILARITY DIRECTIVES (previous candidate overlapped an existing fingerprint — do NOT reuse those templates or phrasings):',
            ...params.avoidanceDirectives.map(d => `- ${d}`)
          ].join('\n')
        : '';

    const userPrompt = [
      `SCHOOL UNIQUENESS NONCE: ${promptNonce} (Attempt #${params.attemptNumber})`,
      params.assessmentCategory ? `ASSESSMENT CATEGORY: ${params.assessmentCategory}` : '',
      params.isVariableBatch
        ? 'VARIABLE QUESTION MODE: Every generated variant MUST test the same learning objective using a completely different real-world scenario, structure, and numeric values so parallel forms cannot be trivially mapped.'
        : '',
      '',
      'REQUIRED QUESTION SPECIFICATION:',
      specSummary,
      params.additionalTeacherGuidance
        ? `\nTEACHER PEDAGOGICAL GUIDANCE: ${params.additionalTeacherGuidance.slice(0, 600)}`
        : '',
      avoidanceBlock,
      '',
      'AUTHORITATIVE APPROVED TEXTBOOK PACKAGE:',
      formatTextbookGroundingContext(params.grounding)
    ]
      .filter(Boolean)
      .join('\n');

    const raw = await this.transport.generateQuestionsJson({
      runtimeConfig,
      modelId,
      systemInstruction,
      userPrompt,
      responseSchema: QUESTION_RESPONSE_SCHEMA,
      timeoutMs: runtimeConfig.timeoutMs
    });

    let parsed: { questions?: unknown; instructions?: unknown };
    try {
      parsed = JSON.parse(raw.rawText) as { questions?: unknown; instructions?: unknown };
    } catch {
      throw new SchoolAssessmentError(
        'GEMINI_GENERATION_FAILED',
        'Gemini returned malformed JSON that failed strict assessment schema parsing.',
        502,
        { modelId, attemptNumber: params.attemptNumber }
      );
    }

    if (!Array.isArray(parsed.questions) || parsed.questions.length === 0) {
      throw new SchoolAssessmentError(
        'GEMINI_GENERATION_FAILED',
        'Gemini returned no candidate questions in its structured response.',
        502,
        { modelId, attemptNumber: params.attemptNumber }
      );
    }

    const instructions = Array.isArray(parsed.instructions)
      ? parsed.instructions.map(i => String(i || '').trim()).filter(Boolean)
      : [];

    return {
      candidates: parsed.questions as CandidateGeneratedQuestion[],
      instructions,
      metadata: {
        modelId,
        authMode: runtimeConfig.authMode,
        promptTokens: raw.promptTokens,
        candidatesTokens: raw.candidatesTokens,
        totalTokens: raw.totalTokens,
        latencyMs: Math.max(1, Date.now() - startedAt),
        promptNonce,
        attemptNumber: params.attemptNumber,
        ...(params.examBodyStandard ? { examBodyStandard: params.examBodyStandard } : {})
      }
    };
  }

  async embedQuestionStemIfConfigured(
    stem: string
  ): Promise<{ vector: number[]; model: string } | null> {
    if (!this.transport.embedText) return null;
    const env = this.getEnv();
    const runtimeConfig = resolveGeminiRuntimeConfig(env);
    if (runtimeConfig.authMode === 'unconfigured') return null;

    // Only invoke live embedding API when explicitly enabled or API key is live and opted in
    const enableLiveEmbeddings = (env.GEMINI_ENABLE_LIVE_EMBEDDINGS || '').trim().toLowerCase() === 'true';
    if (!enableLiveEmbeddings) return null;

    const embedModel = (env.GEMINI_EMBEDDING_MODEL || 'gemini-embedding-2').trim();
    const vector = await this.transport.embedText({
      runtimeConfig,
      modelId: embedModel,
      text: stem
    });
    if (!vector || vector.length === 0) return null;
    return { vector, model: embedModel };
  }
}
