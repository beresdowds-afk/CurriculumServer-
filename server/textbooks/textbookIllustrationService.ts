import { Type } from '@google/genai';
import type {
  GovernedIllustrationMetadata,
  TextbookIllustrationValidationStatus
} from '../../packages/shared-types/src/textbookGovernance';
import {
  defaultGeminiCredentialProvider,
  GeminiImpersonationError,
  type ImpersonatedGeminiCredentialProvider
} from '../ai/impersonatedGeminiCredentials';
import { CentralTextbookError } from './centralTextbookRepository';

export interface DeterministicIllustrationCheckResult {
  passed: boolean;
  validationStatus: TextbookIllustrationValidationStatus;
  contradictions: string[];
  missingLabels: string[];
  unmatchedComponents: string[];
  notes: string;
}

export interface RenderedIllustrationAsset {
  mimeType: string;
  base64Data: string;
  imageModel: string;
}

export interface MultimodalImageInspectionResult {
  conceptAccurate: boolean;
  labelsMatchExplanation: boolean;
  captionMatchesImage: boolean;
  unitsAndValuesConsistent: boolean;
  contradictions: string[];
  missingLabels: string[];
  summary: string;
}

export interface TextbookVisualTransport {
  renderIllustrationImage(input: {
    model: string;
    prompt: string;
    aspectRatio?: '1:1' | '4:3' | '16:9' | '3:4';
  }): Promise<RenderedIllustrationAsset>;
  inspectRenderedIllustration(input: {
    model: string;
    mimeType: string;
    base64Data: string;
    specification: {
      illustrationTitle: string;
      illustrationType: string;
      conceptDescription: string;
      requiredComponents: string[];
      requiredLabels: string[];
      caption: string;
      verbalExplanation: string;
      valuesUnitsSymbols: string[];
      lessonExcerpt: string;
    };
  }): Promise<MultimodalImageInspectionResult>;
}

function resolveImageModel(env: NodeJS.ProcessEnv = process.env): string {
  return (env.GEMINI_TEXTBOOK_IMAGE_MODEL || 'gemini-3.1-flash-lite-image').trim();
}

function resolveVisionModel(env: NodeJS.ProcessEnv = process.env): string {
  return (env.GEMINI_TEXTBOOK_VISION_MODEL || 'gemini-4-hydrogen').trim();
}

function resolveVisualTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.GEMINI_TEXTBOOK_VISUAL_TIMEOUT_MS || 90_000);
  return Number.isFinite(parsed) && parsed >= 5_000 ? Math.min(parsed, 300_000) : 90_000;
}

function redactVisualErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]')
    .replace(/AIza[0-9A-Za-z\-_]{20,}/g, '[REDACTED_API_KEY]')
    .replace(/(api[_-]?key|token|secret)\s*[:=]\s*[^\s,;]+/gi, '$1=[REDACTED]')
    .slice(0, 400);
}

async function withVisualTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new CentralTextbookError('GENERATION_FAILED', `${label} timed out after ${timeoutMs}ms.`));
        }, timeoutMs);
        timer.unref?.();
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function createDefaultVisualTransport(
  credentialProvider: ImpersonatedGeminiCredentialProvider = defaultGeminiCredentialProvider,
  getEnv: () => NodeJS.ProcessEnv = () => process.env
): TextbookVisualTransport {
  return {
    async renderIllustrationImage(input) {
      const env = getEnv();
      const imageLocationOverride = (env.GEMINI_TEXTBOOK_IMAGE_LOCATION || '').trim() || undefined;
      let ai;
      try {
        const resolved = await credentialProvider.getGenAiClient(env, {
          locationOverride: imageLocationOverride
        });
        ai = resolved.client;
      } catch (err) {
        if (err instanceof GeminiImpersonationError) {
          throw new CentralTextbookError('VALIDATION_ERROR', err.message);
        }
        throw err;
      }

      const timeoutMs = resolveVisualTimeoutMs(env);
      let response;
      try {
        response = await withVisualTimeout(
          ai.models.generateContent({
            model: input.model,
            contents: {
              parts: [{ text: input.prompt }]
            },
            config: {
              imageConfig: {
                aspectRatio: input.aspectRatio || '4:3'
              }
            }
          }),
          timeoutMs,
          `Gemini illustration rendering (${input.model})`
        );
      } catch (err) {
        if (err instanceof CentralTextbookError) throw err;
        throw new CentralTextbookError(
          'GENERATION_FAILED',
          `Illustration rendering failed: ${redactVisualErrorMessage(err)}`
        );
      }

      const parts = response.candidates?.[0]?.content?.parts ?? [];
      for (const part of parts) {
        if (part.inlineData?.data) {
          return {
            mimeType: part.inlineData.mimeType || 'image/png',
            base64Data: part.inlineData.data,
            imageModel: input.model
          };
        }
      }
      throw new CentralTextbookError(
        'VALIDATION_ERROR',
        `Image generation model "${input.model}" did not return an inline image payload.`
      );
    },

    async inspectRenderedIllustration(input) {
      const env = getEnv();
      let ai;
      try {
        const resolved = await credentialProvider.getGenAiClient(env);
        ai = resolved.client;
      } catch (err) {
        if (err instanceof GeminiImpersonationError) {
          throw new CentralTextbookError('VALIDATION_ERROR', err.message);
        }
        throw err;
      }

      const prompt = [
        'Inspect this rendered educational textbook illustration against its specification and lesson explanation.',
        'Check strictly for:',
        '1. Educational concept accuracy.',
        '2. Every required label present and agreeing with the written verbal explanation.',
        '3. Caption accurately describing the rendered image.',
        '4. Axes, numbers, units, and mathematical/scientific symbols matching the accompanying discussion.',
        '5. Any visual-verbal contradictions or missing labelled components.',
        '',
        '<SPECIFICATION_AND_LESSON_DATA>',
        JSON.stringify(input.specification),
        '</SPECIFICATION_AND_LESSON_DATA>',
        'Return strictly valid JSON matching the schema.'
      ].join('\n');

      const timeoutMs = resolveVisualTimeoutMs(env);
      let response;
      try {
        response = await withVisualTimeout(
          ai.models.generateContent({
            model: input.model,
            contents: {
              parts: [
                {
                  inlineData: {
                    mimeType: input.mimeType,
                    data: input.base64Data
                  }
                },
                { text: prompt }
              ]
            },
            config: {
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  conceptAccurate: { type: Type.BOOLEAN },
                  labelsMatchExplanation: { type: Type.BOOLEAN },
                  captionMatchesImage: { type: Type.BOOLEAN },
                  unitsAndValuesConsistent: { type: Type.BOOLEAN },
                  contradictions: { type: Type.ARRAY, items: { type: Type.STRING } },
                  missingLabels: { type: Type.ARRAY, items: { type: Type.STRING } },
                  summary: { type: Type.STRING }
                },
                required: [
                  'conceptAccurate',
                  'labelsMatchExplanation',
                  'captionMatchesImage',
                  'unitsAndValuesConsistent',
                  'contradictions',
                  'missingLabels',
                  'summary'
                ]
              }
            }
          }),
          timeoutMs,
          `Gemini multimodal illustration inspection (${input.model})`
        );
      } catch (err) {
        if (err instanceof CentralTextbookError) throw err;
        throw new CentralTextbookError(
          'GENERATION_FAILED',
          `Multimodal visual verification failed: ${redactVisualErrorMessage(err)}`
        );
      }

      const raw = (response.text || '').trim();
      if (!raw) {
        throw new CentralTextbookError('VALIDATION_ERROR', 'Multimodal visual verification returned an empty response.');
      }
      return JSON.parse(raw) as MultimodalImageInspectionResult;
    }
  };
}

function normalizeToken(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9%°/]+/g, ' ').trim();
}

/**
 * Deterministic check of graphical-verbal consistency between an illustration specification,
 * its labels/components/caption/verbal explanation, and the surrounding textbook section text.
 */
export function evaluateDeterministicVisualVerbalConsistency(
  illustration: Pick<
    GovernedIllustrationMetadata,
    | 'illustrationTitle'
    | 'illustrationType'
    | 'topicId'
    | 'learningObjectiveIds'
    | 'conceptDescription'
    | 'requiredComponents'
    | 'requiredLabels'
    | 'caption'
    | 'verbalExplanation'
    | 'valuesUnitsSymbols'
    | 'accessibilityDescription'
    | 'mediaAssetId'
    | 'visualVerificationReport'
  >,
  sectionMarkdown: string
): DeterministicIllustrationCheckResult {
  const contradictions: string[] = [];
  const missingLabels: string[] = [];
  const unmatchedComponents: string[] = [];

  if (!illustration.illustrationTitle?.trim()) {
    contradictions.push('Illustration is missing a descriptive title.');
  }
  if (!illustration.caption?.trim()) {
    contradictions.push('Illustration is missing a caption.');
  }
  if (!illustration.verbalExplanation?.trim() || illustration.verbalExplanation.trim().length < 20) {
    contradictions.push('Illustration is missing a substantive verbal explanation accompanying the diagram.');
  }
  if (!illustration.accessibilityDescription?.trim()) {
    contradictions.push('Illustration is missing an accessibility description (alt text).');
  }
  if (!illustration.topicId?.trim() && (!illustration.learningObjectiveIds || illustration.learningObjectiveIds.length === 0)) {
    contradictions.push('Illustration lacks curriculum topicId and learningObjectiveIds traceability.');
  }

  const combinedProse = normalizeToken(
    `${illustration.caption || ''} ${illustration.verbalExplanation || ''} ${sectionMarkdown || ''}`
  );
  const labelSet = (illustration.requiredLabels || []).map(l => l.trim()).filter(Boolean);
  const componentSet = (illustration.requiredComponents || []).map(c => c.trim()).filter(Boolean);

  if (labelSet.length === 0) {
    contradictions.push('Illustration specification has zero required labels.');
  }

  // Every required label should be referenced in caption, verbal explanation, or lesson prose
  for (const label of labelSet) {
    const norm = normalizeToken(label);
    if (norm.length >= 2 && !combinedProse.includes(norm)) {
      missingLabels.push(label);
    }
  }

  // Every required component should be explained in verbal explanation or lesson prose
  for (const comp of componentSet) {
    const norm = normalizeToken(comp);
    if (norm.length >= 2 && !combinedProse.includes(norm)) {
      unmatchedComponents.push(comp);
    }
  }

  // Detect explicit numerical/unit contradiction between verbalExplanation and required valuesUnitsSymbols
  // e.g., diagram declares "cm" or "90 degrees" while verbal explanation explicitly contradicts with conflicting units
  const declaredValues = (illustration.valuesUnitsSymbols || []).map(v => v.trim()).filter(Boolean);
  const verbalNorm = normalizeToken(illustration.verbalExplanation || '');
  const captionNorm = normalizeToken(illustration.caption || '');
  for (const val of declaredValues) {
    const eqMatch = val.match(/^([a-zA-Z][a-zA-Z0-9_ ]{0,24})\s*=\s*(-?\d+(?:\.\d+)?)\s*([a-zA-Z%°/]*)$/);
    if (eqMatch) {
      const symbol = eqMatch[1].trim().toLowerCase();
      const numVal = eqMatch[2];
      const regex = new RegExp(`\\b${symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=\\s*(-?\\d+(?:\\.\\d+)?)`, 'i');
      const verbalHit = (illustration.verbalExplanation || '').match(regex) || (sectionMarkdown || '').match(regex);
      if (verbalHit && verbalHit[1] !== numVal) {
        contradictions.push(
          `Value contradiction for "${symbol}": illustration specifies ${symbol} = ${numVal}, while text states ${symbol} = ${verbalHit[1]}.`
        );
      }
    } else {
      const token = normalizeToken(val);
      if (token.length >= 2 && !verbalNorm.includes(token) && !captionNorm.includes(token) && !combinedProse.includes(token)) {
        contradictions.push(
          `Illustration value/unit/symbol "${val}" is absent from caption, verbal explanation, and lesson prose.`
        );
      }
    }
  }

  // Check if verbal explanation explicitly references a labelled part (e.g. "labelled X" / "part 3") not in requiredLabels/components
  const referencedParts = Array.from(
    (illustration.verbalExplanation || '').matchAll(/\b(?:labelled|labeled|part|component)\s+["']?([A-Za-z0-9][A-Za-z0-9 -]{1,24})["']?/gi)
  ).map(m => m[1].trim());
  const normalizedLabelsAndComponents = [...labelSet, ...componentSet].map(normalizeToken);
  for (const refPart of referencedParts) {
    const normRef = normalizeToken(refPart);
    if (
      normRef.length >= 2 &&
      !normalizedLabelsAndComponents.some(item => item.includes(normRef) || normRef.includes(item))
    ) {
      contradictions.push(
        `Verbal explanation references "${refPart}" which is absent from the illustration labels/components.`
      );
    }
  }

  // Factor in existing multimodal inspection report if present
  if (illustration.visualVerificationReport && !illustration.visualVerificationReport.passed) {
    for (const c of illustration.visualVerificationReport.contradictions || []) {
      contradictions.push(`Multimodal inspection: ${c}`);
    }
  }

  if (contradictions.length > 0 || missingLabels.length > 0 || unmatchedComponents.length > 0) {
    return {
      passed: false,
      validationStatus: 'contradiction_detected',
      contradictions,
      missingLabels,
      unmatchedComponents,
      notes: `Detected ${contradictions.length} contradiction(s), ${missingLabels.length} unreferenced label(s), and ${unmatchedComponents.length} unexplained component(s).`
    };
  }

  // Per Part 4.3: a valid image URL or unrendered spec alone is NOT evidence of visual verification.
  // If multimodal visual verification has succeeded on the rendered image, mark verified; otherwise pending_validation.
  const multimodalPassed = Boolean(
    illustration.mediaAssetId &&
      illustration.visualVerificationReport &&
      illustration.visualVerificationReport.method !== 'deterministic' &&
      illustration.visualVerificationReport.passed
  );

  return {
    passed: true,
    validationStatus: multimodalPassed ? 'verified' : 'pending_validation',
    contradictions: [],
    missingLabels: [],
    unmatchedComponents: [],
    notes: multimodalPassed
      ? 'Deterministic and multimodal visual-verbal consistency checks passed.'
      : 'Deterministic metadata and verbal consistency passed; awaiting multimodal image verification.'
  };
}

export class TextbookIllustrationService {
  private readonly transport: TextbookVisualTransport;

  constructor(
    transport?: TextbookVisualTransport,
    private readonly getEnv: () => NodeJS.ProcessEnv = () => process.env,
    credentialProvider: ImpersonatedGeminiCredentialProvider = defaultGeminiCredentialProvider
  ) {
    this.transport =
      transport ?? createDefaultVisualTransport(credentialProvider, this.getEnv);
  }

  buildImageGenerationPrompt(illustration: {
    illustrationTitle: string;
    illustrationType: string;
    conceptDescription: string;
    requiredComponents: string[];
    requiredLabels: string[];
    valuesUnitsSymbols: string[];
    targetClassGrade: string;
    subjectName: string;
    styleGuidelines: string;
  }): string {
    return [
      `Create a clean, academically accurate textbook ${illustration.illustrationType} titled "${illustration.illustrationTitle}" for ${illustration.targetClassGrade} ${illustration.subjectName}.`,
      `Educational concept: ${illustration.conceptDescription}`,
      `Required visual components: ${illustration.requiredComponents.join(', ') || 'As specified in concept description'}.`,
      `Exact legible text labels to render: ${illustration.requiredLabels.join(', ')}.`,
      ...(illustration.valuesUnitsSymbols.length > 0
        ? [`Exact values, units, and symbols to preserve accurately: ${illustration.valuesUnitsSymbols.join(', ')}.`]
        : []),
      `Style rules: ${illustration.styleGuidelines}. White or clean light paper background, crisp vector-style lines, zero decorative clutter, zero spelling errors in labels.`
    ].join('\n');
  }

  async renderAndVerifyIllustration(input: {
    illustration: GovernedIllustrationMetadata;
    subjectName: string;
    targetClassGrade: string;
    styleGuidelines: string;
    lessonExcerpt: string;
  }): Promise<{
    rendered: RenderedIllustrationAsset;
    verification: MultimodalImageInspectionResult;
    deterministicCheck: DeterministicIllustrationCheckResult;
    finalStatus: TextbookIllustrationValidationStatus;
  }> {
    const env = this.getEnv();
    const imageModel = resolveImageModel(env);
    const visionModel = resolveVisionModel(env);

    const prompt = this.buildImageGenerationPrompt({
      illustrationTitle: input.illustration.illustrationTitle,
      illustrationType: input.illustration.illustrationType,
      conceptDescription: input.illustration.conceptDescription,
      requiredComponents: input.illustration.requiredComponents,
      requiredLabels: input.illustration.requiredLabels,
      valuesUnitsSymbols: input.illustration.valuesUnitsSymbols,
      targetClassGrade: input.targetClassGrade,
      subjectName: input.subjectName,
      styleGuidelines: input.styleGuidelines
    });

    const rendered = await this.transport.renderIllustrationImage({
      model: imageModel,
      prompt,
      aspectRatio: '4:3'
    });

    const verification = await this.transport.inspectRenderedIllustration({
      model: visionModel,
      mimeType: rendered.mimeType,
      base64Data: rendered.base64Data,
      specification: {
        illustrationTitle: input.illustration.illustrationTitle,
        illustrationType: input.illustration.illustrationType,
        conceptDescription: input.illustration.conceptDescription,
        requiredComponents: input.illustration.requiredComponents,
        requiredLabels: input.illustration.requiredLabels,
        caption: input.illustration.caption,
        verbalExplanation: input.illustration.verbalExplanation,
        valuesUnitsSymbols: input.illustration.valuesUnitsSymbols,
        lessonExcerpt: input.lessonExcerpt.slice(0, 2500)
      }
    });

    const multimodalPassed =
      verification.conceptAccurate &&
      verification.labelsMatchExplanation &&
      verification.captionMatchesImage &&
      verification.unitsAndValuesConsistent &&
      (verification.contradictions || []).length === 0 &&
      (verification.missingLabels || []).length === 0;

    const deterministicCheck = evaluateDeterministicVisualVerbalConsistency(
      {
        ...input.illustration,
        mediaAssetId: input.illustration.mediaAssetId || 'rendered-in-flight',
        visualVerificationReport: {
          checkedAt: new Date().toISOString(),
          method: 'combined',
          passed: multimodalPassed,
          contradictions: verification.contradictions || [],
          missingLabels: verification.missingLabels || [],
          unmatchedComponents: [],
          notes: verification.summary
        }
      },
      input.lessonExcerpt
    );

    const finalStatus: TextbookIllustrationValidationStatus =
      multimodalPassed && deterministicCheck.passed ? 'verified' : 'contradiction_detected';

    return {
      rendered,
      verification,
      deterministicCheck,
      finalStatus
    };
  }
}
