/**
 * English-Only Browser Microphone Input Controller & Curriculum Instruction Parser
 *
 * Design invariants (Phase 6):
 *  - English speech recognition ONLY (`en-NG` primary for Nigerian English accents,
 *    with `en-GB` / `en-US` fallback). Never switches microphone capture to non-English ASR.
 *  - Explicit user-initiated activation ONLY (never auto-activates on mount).
 *  - Graceful handling of microphone permission denial and unsupported browsers.
 *  - Editable English transcript before submission so teachers can verify/correct text.
 *  - Output language is strictly independent of English voice input language.
 *  - Text-only output: ZERO text-to-speech (`speechSynthesis` is never used).
 */

import type { MultilingualOperation } from '../../packages/shared-types/src/multilingualCurriculum';

export type EnglishRecognitionLocale = 'en-NG' | 'en-GB' | 'en-US';

export type VoiceInputStatus =
  | 'idle'
  | 'listening'
  | 'unsupported'
  | 'permission_denied'
  | 'error';

export interface SpeechRecognitionResultLike {
  readonly isFinal?: boolean;
  readonly [index: number]: { readonly transcript: string } | undefined;
}

export interface SpeechRecognitionEventLike {
  readonly results: ArrayLike<SpeechRecognitionResultLike>;
}

export interface SpeechRecognitionErrorEventLike {
  readonly error: string;
  readonly message?: string;
}

export interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort?: () => void;
}

export type SpeechRecognitionConstructorLike = new () => SpeechRecognitionLike;

export interface EnglishVoiceInputOptions {
  locale?: EnglishRecognitionLocale;
  recognitionConstructor?: SpeechRecognitionConstructorLike | null;
  onTranscriptChange: (transcript: string) => void;
  onStatusChange?: (status: VoiceInputStatus, message?: string | null) => void;
}

export interface EnglishVoiceInputController {
  readonly inputLanguage: 'en';
  readonly locale: EnglishRecognitionLocale;
  readonly ttsEnabled: false;
  isSupported(): boolean;
  getStatus(): VoiceInputStatus;
  getErrorMessage(): string | null;
  start(): boolean;
  stop(): void;
  dispose(): void;
}

export interface ParsedEnglishVoiceInstruction {
  rawTranscript: string;
  inputLanguage: 'en';
  detectedClassGrade: string | null;
  detectedTerm: 'Term 1' | 'Term 2' | 'Term 3' | null;
  detectedSubject: string | null;
  detectedOutputLanguage: string | null;
  detectedOperation: MultilingualOperation;
  requestedArtifacts: Array<
    'lesson_note' | 'textbook_chapter' | 'f16_lecture_notes' | 'f17_teaching_guide' | 'assessment'
  >;
  topicHint: string | null;
}

const ALLOWED_ENGLISH_LOCALES: ReadonlySet<EnglishRecognitionLocale> = new Set([
  'en-NG',
  'en-GB',
  'en-US'
]);

export function resolveBrowserSpeechRecognitionConstructor(
  win: unknown = typeof window !== 'undefined' ? window : undefined
): SpeechRecognitionConstructorLike | null {
  if (!win || typeof win !== 'object') return null;
  const candidate = win as {
    SpeechRecognition?: SpeechRecognitionConstructorLike;
    webkitSpeechRecognition?: SpeechRecognitionConstructorLike;
  };
  return candidate.SpeechRecognition || candidate.webkitSpeechRecognition || null;
}

/**
 * Create an English-only, explicitly user-initiated microphone input controller.
 * Never activates automatically and never invokes browser text-to-speech.
 */
export function createEnglishVoiceInputController(
  options: EnglishVoiceInputOptions
): EnglishVoiceInputController {
  const locale: EnglishRecognitionLocale =
    options.locale && ALLOWED_ENGLISH_LOCALES.has(options.locale) ? options.locale : 'en-NG';
  const Ctor =
    options.recognitionConstructor !== undefined
      ? options.recognitionConstructor
      : resolveBrowserSpeechRecognitionConstructor();

  let status: VoiceInputStatus = Ctor ? 'idle' : 'unsupported';
  let errorMessage: string | null = Ctor
    ? null
    : 'Voice input is not supported in this browser. Type your English instruction directly instead.';
  let recognition: SpeechRecognitionLike | null = null;

  const setStatus = (next: VoiceInputStatus, msg: string | null = null) => {
    status = next;
    errorMessage = msg;
    options.onStatusChange?.(next, msg);
  };

  const stop = () => {
    if (recognition) {
      try {
        recognition.stop();
      } catch {
        // ignore stop errors when already inactive
      }
    }
    if (status === 'listening') {
      setStatus('idle', null);
    }
  };

  const start = (): boolean => {
    if (!Ctor) {
      setStatus(
        'unsupported',
        'Voice input is not supported in this browser. Type your English instruction directly instead.'
      );
      return false;
    }

    if (status === 'listening') {
      return true;
    }

    try {
      const instance = new Ctor();
      // Strictly English-only ASR regardless of selected educational output language
      instance.lang = locale;
      instance.continuous = false;
      instance.interimResults = true;

      instance.onresult = (event: SpeechRecognitionEventLike) => {
        const chunks: string[] = [];
        for (let i = 0; i < event.results.length; i += 1) {
          const item = event.results[i];
          const text = item?.[0]?.transcript;
          if (typeof text === 'string' && text.trim()) {
            chunks.push(text.trim());
          }
        }
        const combined = chunks.join(' ').trim();
        if (combined) {
          options.onTranscriptChange(combined);
        }
      };

      instance.onerror = (event: SpeechRecognitionErrorEventLike) => {
        const errCode = String(event?.error || 'unknown').toLowerCase();
        if (errCode === 'not-allowed' || errCode === 'service-not-allowed') {
          setStatus(
            'permission_denied',
            'Microphone permission was denied. Allow microphone access in your browser settings or type your instruction directly.'
          );
          return;
        }
        if (errCode === 'no-speech') {
          setStatus('error', 'No English speech was detected. Please try speaking again or type your instruction.');
          return;
        }
        if (errCode === 'audio-capture') {
          setStatus('error', 'No microphone was found on this device. Type your instruction directly instead.');
          return;
        }
        setStatus(
          'error',
          event?.message || 'Microphone capture failed. You can edit or type your English instruction directly.'
        );
      };

      instance.onend = () => {
        if (status === 'listening') {
          setStatus('idle', null);
        }
      };

      recognition = instance;
      instance.start();
      setStatus('listening', null);
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to start microphone input.';
      const isDenied = /denied|not-allowed|permission/i.test(msg);
      setStatus(
        isDenied ? 'permission_denied' : 'error',
        isDenied
          ? 'Microphone permission was denied. Type your instruction directly instead.'
          : msg
      );
      return false;
    }
  };

  const dispose = () => {
    if (recognition) {
      try {
        recognition.abort?.();
      } catch {
        // ignore
      }
      recognition.onresult = null;
      recognition.onerror = null;
      recognition.onend = null;
      recognition = null;
    }
  };

  return {
    inputLanguage: 'en',
    locale,
    ttsEnabled: false,
    isSupported: () => Boolean(Ctor),
    getStatus: () => status,
    getErrorMessage: () => errorMessage,
    start,
    stop,
    dispose
  };
}

/**
 * Parse a spoken or edited English instruction into structured multilingual
 * curriculum retrieval & generation parameters while keeping `inputLanguage: 'en'`
 * strictly independent of the requested `detectedOutputLanguage`.
 */
export function parseEnglishCurriculumInstruction(
  transcript: string
): ParsedEnglishVoiceInstruction {
  const raw = String(transcript || '').normalize('NFC').trim();
  const lower = raw.toLowerCase();

  // 1. Detect class grade (Primary 1-6, JSS 1-3, SSS/SS 1-3)
  let detectedClassGrade: string | null = null;
  const primaryMatch = raw.match(/\b(?:primary|pry|basic)\s*([1-6])\b/i);
  const jssMatch = raw.match(/\b(?:jss|js|junior secondary(?: school)?)\s*([1-3])\b/i);
  const sssMatch = raw.match(/\b(?:sss|ss|senior secondary(?: school)?)\s*([1-3])\b/i);
  if (jssMatch) {
    detectedClassGrade = `JSS ${jssMatch[1]}`;
  } else if (sssMatch) {
    detectedClassGrade = `SS ${sssMatch[1]}`;
  } else if (primaryMatch) {
    detectedClassGrade = `Primary ${primaryMatch[1]}`;
  }

  // 2. Detect term
  let detectedTerm: 'Term 1' | 'Term 2' | 'Term 3' | null = null;
  if (/\b(first|1st)\s+term\b|\bterm\s*1\b/i.test(lower)) detectedTerm = 'Term 1';
  else if (/\b(second|2nd)\s+term\b|\bterm\s*2\b/i.test(lower)) detectedTerm = 'Term 2';
  else if (/\b(third|3rd)\s+term\b|\bterm\s*3\b/i.test(lower)) detectedTerm = 'Term 3';

  // 3. Detect operation (transliteration vs translation vs native generation)
  let detectedOperation: MultilingualOperation = 'native_generation';
  if (/\btransliterat(?:e|ion|ing)\b/i.test(lower)) {
    detectedOperation = 'transliteration';
  } else if (/\btranslat(?:e|ion|ing)\b/i.test(lower)) {
    detectedOperation = 'translation';
  }

  // 4. Detect requested output language (independent of English input)
  let detectedOutputLanguage: string | null = null;
  const targetLangChecks: Array<[RegExp, string]> = [
    [/\byoruba\b/i, 'yo'],
    [/\bigbo\b/i, 'ig'],
    [/\bhausa\b/i, 'ha'],
    [/\barabic\b/i, 'ar'],
    [/\bfrench\b/i, 'fr'],
    [/\bin\s+english\b|\binto\s+english\b|\benglish\s+language\b/i, 'en']
  ];
  // Prioritize explicit "in/into <lang>" phrasing first
  const explicitTargetMatch = lower.match(/\b(?:in|into|to)\s+(yoruba|igbo|hausa|arabic|french|english)\b/i);
  if (explicitTargetMatch) {
    const langWord = explicitTargetMatch[1].toLowerCase();
    detectedOutputLanguage =
      langWord === 'yoruba'
        ? 'yo'
        : langWord === 'igbo'
          ? 'ig'
          : langWord === 'hausa'
            ? 'ha'
            : langWord === 'arabic'
              ? 'ar'
              : langWord === 'french'
                ? 'fr'
                : 'en';
  } else {
    for (const [pattern, code] of targetLangChecks) {
      if (pattern.test(lower)) {
        detectedOutputLanguage = code;
        break;
      }
    }
  }

  // 5. Detect subject
  const subjectPatterns: Array<[RegExp, string]> = [
    [/\byoruba(?:\s+language)?\b/i, 'Yoruba Language'],
    [/\bigbo(?:\s+language)?\b/i, 'Igbo Language'],
    [/\bhausa(?:\s+language)?\b/i, 'Hausa Language'],
    [/\barabic(?:\s+language)?\b/i, 'Arabic Language'],
    [/\bfrench(?:\s+language)?\b/i, 'French Language'],
    [/\bmathematics\b|\bmaths\b/i, 'Mathematics'],
    [/\bbasic science\b/i, 'Basic Science'],
    [/\bbiology\b/i, 'Biology'],
    [/\bchemistry\b/i, 'Chemistry'],
    [/\bphysics\b/i, 'Physics'],
    [/\benglish(?:\s+studies|\s+language)?\b/i, 'English Studies'],
    [/\bcivic education\b/i, 'Civic Education'],
    [/\bsocial studies\b/i, 'Social Studies'],
    [/\bislamic(?: religious)? studies\b|\birs\b/i, 'Islamic Religious Studies']
  ];
  let detectedSubject: string | null = null;
  for (const [pattern, label] of subjectPatterns) {
    if (pattern.test(raw)) {
      detectedSubject = label;
      break;
    }
  }

  // 6. Detect requested educational artifacts
  const requestedArtifacts: ParsedEnglishVoiceInstruction['requestedArtifacts'] = [];
  if (/\blesson\s*(?:note|plan)s?\b/i.test(lower)) requestedArtifacts.push('lesson_note');
  if (/\btextbook\s*(?:chapter|outline|section)s?\b/i.test(lower)) requestedArtifacts.push('textbook_chapter');
  if (/\bf16\b|\blecture\s*notes?\b/i.test(lower)) requestedArtifacts.push('f16_lecture_notes');
  if (/\bf17\b|\bteaching\s*guides?\b/i.test(lower)) requestedArtifacts.push('f17_teaching_guide');
  if (/\bassessment\b|\bquiz\b|\bexam(?:ination)?\b|\bexercise/i.test(lower)) requestedArtifacts.push('assessment');

  // 7. Extract topic hint after "on <topic>" or "about <topic>"
  const topicMatch = raw.match(/\b(?:on|about|covering)\s+([^.,;]+?)(?:\s+(?:for|in|into)\b|[.,;]|$)/i);
  const topicHint = topicMatch ? topicMatch[1].trim() : null;

  return {
    rawTranscript: raw,
    inputLanguage: 'en',
    detectedClassGrade,
    detectedTerm,
    detectedSubject,
    detectedOutputLanguage,
    detectedOperation,
    requestedArtifacts,
    topicHint
  };
}
