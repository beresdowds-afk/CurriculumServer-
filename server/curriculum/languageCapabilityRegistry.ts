/**
 * Phase 1 — Central Language Capability Registry.
 *
 * Authoritative registry owned by Curriculum Server and shared across
 * Curriculum Flow school instances and Teacher's Suite.
 *
 * Key governance invariants:
 *  - Distinguishes Gemini/Vertex AI language generation support from official
 *    authoritative curriculum availability.
 *  - Covers English, Yoruba, Igbo, Hausa, Arabic, and French initially while
 *    allowing dynamic discovery/registration of additional languages found in
 *    authoritative curriculum records (never hardcoded exclusively to 6).
 *  - Does NOT treat Arabic passages inside Islamic Religious Studies as an
 *    official Arabic Language curriculum.
 *  - Does NOT divide the combined NERDC `jss-nigerian-languages` record into
 *    three fabricated independent official curricula.
 */

import type {
  LanguageCapabilityRecord,
  LanguageCode,
  LanguageMetadataContext,
  MultilingualOperation,
  WritingDirection
} from '../../packages/shared-types/src/multilingualCurriculum';

const CORE_LANGUAGE_CAPABILITIES: readonly LanguageCapabilityRecord[] = [
  {
    languageId: 'en',
    name: 'English',
    nativeName: 'English',
    locale: 'en-NG',
    nativeScript: 'Latin',
    writingDirection: 'ltr',
    associatedCurriculumSubjects: [
      'English Studies',
      'English Language',
      'Mathematics',
      'Basic Science',
      'Biology',
      'Chemistry',
      'Physics',
      'Civic Education',
      'Social Studies',
      'Economics',
      'Government',
      'Literature-in-English'
    ],
    supportedGenerationOperations: ['native_generation', 'translation', 'transliteration'],
    translationSupported: true,
    transliterationSupported: true,
    supportedTransliterationPairs: [
      { fromScript: 'Arabic', toScript: 'Latin', label: 'Arabic to Latin (Romanized)' }
    ],
    aiGenerationSupported: true,
    curriculumAvailability: {
      overallStatus: 'official_independent',
      byLevel: [
        {
          educationLevel: 'primary',
          classes: ['Primary 1', 'Primary 2', 'Primary 3', 'Primary 4', 'Primary 5', 'Primary 6'],
          availabilityStatus: 'official_independent',
          authoritativeSubjectIds: ['pry-english-studies'],
          sourceNote: 'NERDC Primary English Studies corpus indexed in Central Curriculum repository.'
        },
        {
          educationLevel: 'jss',
          classes: ['JSS 1', 'JSS 2', 'JSS 3'],
          availabilityStatus: 'official_independent',
          authoritativeSubjectIds: ['jss-english-studies'],
          sourceNote: 'NERDC JSS English Studies corpus indexed in Central Curriculum repository.'
        },
        {
          educationLevel: 'sss',
          classes: ['SS 1', 'SS 2', 'SS 3', 'SSS 1', 'SSS 2', 'SSS 3'],
          availabilityStatus: 'official_independent',
          authoritativeSubjectIds: ['sss-english-language'],
          sourceNote: 'NERDC SSS English Language corpus indexed in Central Curriculum repository.'
        }
      ],
      notes: 'Authoritative English-medium curriculum records exist across Primary 1–6, JSS 1–3, and SSS 1–3.'
    },
    linguisticValidationStatus: 'validated',
    educationalValidationStatus: 'validated',
    productionReadiness: 'ready'
  },
  {
    languageId: 'yo',
    name: 'Yoruba',
    nativeName: 'Èdè Yorùbá',
    locale: 'yo-NG',
    nativeScript: 'Latin (Yoruba diacritics & subdots)',
    writingDirection: 'ltr',
    associatedCurriculumSubjects: ['Yoruba Language', 'Nigerian Languages (Hausa / Igbo / Yoruba)'],
    supportedGenerationOperations: ['native_generation', 'translation'],
    translationSupported: true,
    transliterationSupported: false,
    supportedTransliterationPairs: [],
    aiGenerationSupported: true,
    curriculumAvailability: {
      overallStatus: 'combined_multilingual_record',
      byLevel: [
        {
          educationLevel: 'primary',
          classes: ['Primary 1', 'Primary 2', 'Primary 3', 'Primary 4', 'Primary 5', 'Primary 6'],
          availabilityStatus: 'missing_curriculum',
          authoritativeSubjectIds: [],
          sourceNote: 'No independent official NERDC Primary Yoruba Language curriculum document is currently indexed.'
        },
        {
          educationLevel: 'jss',
          classes: ['JSS 1', 'JSS 2', 'JSS 3'],
          availabilityStatus: 'combined_multilingual_record',
          authoritativeSubjectIds: ['jss-nigerian-languages'],
          sourceNote:
            'Covered only under combined NERDC JSS record (jss-nigerian-languages / NIG-LANG-JSS). Independent official NERDC Ede Yoruba syllabus documents have not yet been acquired separately.'
        },
        {
          educationLevel: 'sss',
          classes: ['SS 1', 'SS 2', 'SS 3', 'SSS 1', 'SSS 2', 'SSS 3'],
          availabilityStatus: 'missing_curriculum',
          authoritativeSubjectIds: [],
          sourceNote: 'No independent official NERDC SSS Yoruba Language curriculum document is currently indexed.'
        }
      ],
      notes:
        'Gemini can generate and translate educational content in Yoruba with tone marks and subdots, but official curriculum coverage is currently limited to the combined JSS Nigerian Languages record.'
    },
    linguisticValidationStatus: 'pending_review',
    educationalValidationStatus: 'pending_review',
    productionReadiness: 'beta_pending_linguistic_review'
  },
  {
    languageId: 'ig',
    name: 'Igbo',
    nativeName: 'Asụsụ Igbo',
    locale: 'ig-NG',
    nativeScript: 'Latin (Igbo orthography & subdots)',
    writingDirection: 'ltr',
    associatedCurriculumSubjects: ['Igbo Language', 'Nigerian Languages (Hausa / Igbo / Yoruba)'],
    supportedGenerationOperations: ['native_generation', 'translation'],
    translationSupported: true,
    transliterationSupported: false,
    supportedTransliterationPairs: [],
    aiGenerationSupported: true,
    curriculumAvailability: {
      overallStatus: 'combined_multilingual_record',
      byLevel: [
        {
          educationLevel: 'primary',
          classes: ['Primary 1', 'Primary 2', 'Primary 3', 'Primary 4', 'Primary 5', 'Primary 6'],
          availabilityStatus: 'missing_curriculum',
          authoritativeSubjectIds: [],
          sourceNote: 'No independent official NERDC Primary Igbo Language curriculum document is currently indexed.'
        },
        {
          educationLevel: 'jss',
          classes: ['JSS 1', 'JSS 2', 'JSS 3'],
          availabilityStatus: 'combined_multilingual_record',
          authoritativeSubjectIds: ['jss-nigerian-languages'],
          sourceNote:
            'Covered only under combined NERDC JSS record (jss-nigerian-languages / NIG-LANG-JSS). Independent official NERDC Asusu Igbo syllabus documents have not yet been acquired separately.'
        },
        {
          educationLevel: 'sss',
          classes: ['SS 1', 'SS 2', 'SS 3', 'SSS 1', 'SSS 2', 'SSS 3'],
          availabilityStatus: 'missing_curriculum',
          authoritativeSubjectIds: [],
          sourceNote: 'No independent official NERDC SSS Igbo Language curriculum document is currently indexed.'
        }
      ],
      notes:
        'Gemini can generate and translate educational content in Igbo preserving orthography (ị, ọ, ụ, ṅ), but official curriculum coverage is currently limited to the combined JSS Nigerian Languages record.'
    },
    linguisticValidationStatus: 'pending_review',
    educationalValidationStatus: 'pending_review',
    productionReadiness: 'beta_pending_linguistic_review'
  },
  {
    languageId: 'ha',
    name: 'Hausa',
    nativeName: 'Harshen Hausa',
    locale: 'ha-NG',
    nativeScript: 'Latin (Boko orthography with ɓ, ɗ, ƙ, ƴ)',
    writingDirection: 'ltr',
    associatedCurriculumSubjects: ['Hausa Language', 'Nigerian Languages (Hausa / Igbo / Yoruba)'],
    supportedGenerationOperations: ['native_generation', 'translation', 'transliteration'],
    translationSupported: true,
    transliterationSupported: true,
    supportedTransliterationPairs: [
      { fromScript: 'Latin (Boko)', toScript: 'Arabic (Ajami)', label: 'Hausa Boko (Latin) to Ajami (Arabic script)' },
      { fromScript: 'Arabic (Ajami)', toScript: 'Latin (Boko)', label: 'Hausa Ajami (Arabic script) to Boko (Latin)' }
    ],
    aiGenerationSupported: true,
    curriculumAvailability: {
      overallStatus: 'combined_multilingual_record',
      byLevel: [
        {
          educationLevel: 'primary',
          classes: ['Primary 1', 'Primary 2', 'Primary 3', 'Primary 4', 'Primary 5', 'Primary 6'],
          availabilityStatus: 'missing_curriculum',
          authoritativeSubjectIds: [],
          sourceNote: 'No independent official NERDC Primary Hausa Language curriculum document is currently indexed.'
        },
        {
          educationLevel: 'jss',
          classes: ['JSS 1', 'JSS 2', 'JSS 3'],
          availabilityStatus: 'combined_multilingual_record',
          authoritativeSubjectIds: ['jss-nigerian-languages'],
          sourceNote:
            'Covered only under combined NERDC JSS record (jss-nigerian-languages / NIG-LANG-JSS). Independent official NERDC Harshen Hausa syllabus documents have not yet been acquired separately.'
        },
        {
          educationLevel: 'sss',
          classes: ['SS 1', 'SS 2', 'SS 3', 'SSS 1', 'SSS 2', 'SSS 3'],
          availabilityStatus: 'missing_curriculum',
          authoritativeSubjectIds: [],
          sourceNote: 'No independent official NERDC SSS Hausa Language curriculum document is currently indexed.'
        }
      ],
      notes:
        'Gemini can generate and translate educational content in Hausa (Boko) and transliterate Boko/Ajami, but official curriculum coverage is currently limited to the combined JSS Nigerian Languages record.'
    },
    linguisticValidationStatus: 'pending_review',
    educationalValidationStatus: 'pending_review',
    productionReadiness: 'beta_pending_linguistic_review'
  },
  {
    languageId: 'ar',
    name: 'Arabic',
    nativeName: 'اللغة العربية',
    locale: 'ar-SA',
    nativeScript: 'Arabic',
    writingDirection: 'rtl',
    associatedCurriculumSubjects: ['Arabic Language'],
    supportedGenerationOperations: ['native_generation', 'translation', 'transliteration'],
    translationSupported: true,
    transliterationSupported: true,
    supportedTransliterationPairs: [
      { fromScript: 'Arabic', toScript: 'Latin', label: 'Arabic script to Latin transliteration' },
      { fromScript: 'Latin', toScript: 'Arabic', label: 'Latin transliteration to Arabic script' }
    ],
    aiGenerationSupported: true,
    curriculumAvailability: {
      overallStatus: 'missing_curriculum',
      byLevel: [
        {
          educationLevel: 'primary',
          classes: ['Primary 1', 'Primary 2', 'Primary 3', 'Primary 4', 'Primary 5', 'Primary 6'],
          availabilityStatus: 'missing_curriculum',
          authoritativeSubjectIds: [],
          sourceNote: 'No official NERDC Primary Arabic Language curriculum document is currently indexed.'
        },
        {
          educationLevel: 'jss',
          classes: ['JSS 1', 'JSS 2', 'JSS 3'],
          availabilityStatus: 'missing_curriculum',
          authoritativeSubjectIds: [],
          sourceNote:
            'No independent official NERDC JSS Arabic Language curriculum is indexed. Arabic Quranic verses inside Islamic Religious Studies (jss-irs) are NOT a complete Arabic Language curriculum.'
        },
        {
          educationLevel: 'sss',
          classes: ['SS 1', 'SS 2', 'SS 3', 'SSS 1', 'SSS 2', 'SSS 3'],
          availabilityStatus: 'missing_curriculum',
          authoritativeSubjectIds: [],
          sourceNote:
            'No independent official NERDC SSS Arabic Language curriculum is indexed. Arabic Hadith excerpts inside Islamic Religious Studies (sss-irs) are NOT a complete Arabic Language curriculum.'
        }
      ],
      notes:
        'Arabic native generation, translation, and Arabic<->Latin transliteration are supported in RTL Unicode, but no independent approved Arabic Language curriculum is indexed yet.'
    },
    linguisticValidationStatus: 'pending_review',
    educationalValidationStatus: 'pending_review',
    productionReadiness: 'curriculum_unavailable'
  },
  {
    languageId: 'fr',
    name: 'French',
    nativeName: 'Français',
    locale: 'fr-FR',
    nativeScript: 'Latin (French accents)',
    writingDirection: 'ltr',
    associatedCurriculumSubjects: ['French Language'],
    supportedGenerationOperations: ['native_generation', 'translation'],
    translationSupported: true,
    transliterationSupported: false,
    supportedTransliterationPairs: [],
    aiGenerationSupported: true,
    curriculumAvailability: {
      overallStatus: 'official_independent',
      byLevel: [
        {
          educationLevel: 'primary',
          classes: ['Primary 1', 'Primary 2', 'Primary 3', 'Primary 4', 'Primary 5', 'Primary 6'],
          availabilityStatus: 'missing_curriculum',
          authoritativeSubjectIds: [],
          sourceNote: 'No official NERDC Primary French Language curriculum document is currently indexed.'
        },
        {
          educationLevel: 'jss',
          classes: ['JSS 1', 'JSS 2', 'JSS 3'],
          availabilityStatus: 'official_independent',
          authoritativeSubjectIds: ['jss-french-language'],
          sourceNote: 'Official NERDC JSS French Language record (jss-french-language / FRN-JSS) indexed.'
        },
        {
          educationLevel: 'sss',
          classes: ['SS 1', 'SS 2', 'SS 3', 'SSS 1', 'SSS 2', 'SSS 3'],
          availabilityStatus: 'missing_curriculum',
          authoritativeSubjectIds: [],
          sourceNote: 'No official NERDC SSS French Language curriculum document is currently indexed.'
        }
      ],
      notes: 'Authoritative French Language curriculum exists for JSS 1–3; Primary and SSS French require official syllabus acquisition.'
    },
    linguisticValidationStatus: 'validated',
    educationalValidationStatus: 'pending_review',
    productionReadiness: 'beta_pending_linguistic_review'
  }
];

const LANGUAGE_ALIASES: Record<string, LanguageCode> = {
  en: 'en',
  'en-ng': 'en',
  'en-gb': 'en',
  'en-us': 'en',
  english: 'en',
  yo: 'yo',
  'yo-ng': 'yo',
  yoruba: 'yo',
  'ede yoruba': 'yo',
  'èdè yorùbá': 'yo',
  ig: 'ig',
  'ig-ng': 'ig',
  igbo: 'ig',
  'asusu igbo': 'ig',
  'asụsụ igbo': 'ig',
  ha: 'ha',
  'ha-ng': 'ha',
  hausa: 'ha',
  'harshen hausa': 'ha',
  ar: 'ar',
  'ar-sa': 'ar',
  'ar-eg': 'ar',
  arabic: 'ar',
  'arabic language': 'ar',
  'العربية': 'ar',
  'اللغة العربية': 'ar',
  fr: 'fr',
  'fr-fr': 'fr',
  french: 'fr',
  français: 'fr',
  francais: 'fr'
};

export class CentralLanguageCapabilityRegistry {
  private readonly records = new Map<string, LanguageCapabilityRecord>();

  constructor(initialRecords: readonly LanguageCapabilityRecord[] = CORE_LANGUAGE_CAPABILITIES) {
    for (const rec of initialRecords) {
      this.records.set(rec.languageId.toLowerCase(), structuredClone(rec));
    }
  }

  normalizeLanguageCode(input: string | null | undefined): LanguageCode | null {
    if (!input || typeof input !== 'string') return null;
    const cleaned = input.trim().toLowerCase();
    if (!cleaned) return null;
    if (LANGUAGE_ALIASES[cleaned]) return LANGUAGE_ALIASES[cleaned];
    const baseTag = cleaned.split(/[-_]/)[0];
    if (this.records.has(cleaned)) return cleaned;
    if (this.records.has(baseTag)) return baseTag;
    if (LANGUAGE_ALIASES[baseTag]) return LANGUAGE_ALIASES[baseTag];
    // Allow valid ISO-639-1 / ISO-639-3 identifiers even for newly discovered languages
    if (/^[a-z]{2,3}$/.test(baseTag)) return baseTag;
    return null;
  }

  getLanguage(codeOrName: string | null | undefined): LanguageCapabilityRecord | null {
    const code = this.normalizeLanguageCode(codeOrName);
    if (!code) return null;
    const found = this.records.get(code.toLowerCase());
    return found ? structuredClone(found) : null;
  }

  getWritingDirection(codeOrName: string | null | undefined): WritingDirection {
    const record = this.getLanguage(codeOrName);
    if (record) return record.writingDirection;
    const normalized = this.normalizeLanguageCode(codeOrName);
    return normalized === 'ar' ? 'rtl' : 'ltr';
  }

  listLanguages(options?: {
    onlyWithOfficialCurriculum?: boolean;
    operation?: MultilingualOperation;
  }): LanguageCapabilityRecord[] {
    let items = Array.from(this.records.values()).map(r => structuredClone(r));
    if (options?.onlyWithOfficialCurriculum) {
      items = items.filter(r => r.curriculumAvailability.overallStatus !== 'missing_curriculum');
    }
    if (options?.operation) {
      items = items.filter(r => r.supportedGenerationOperations.includes(options.operation!));
    }
    return items;
  }

  /**
   * Registers an additional language discovered in an authoritative curriculum repository
   * (e.g. Swahili, Efik, Ibibio, Fulfulde, Spanish) without hardcoding the app to 6 languages.
   */
  registerDiscoveredLanguage(input: {
    languageId: string;
    name: string;
    nativeName?: string;
    locale: string;
    nativeScript: string;
    writingDirection: WritingDirection;
    associatedCurriculumSubjects?: string[];
    authoritativeSubjectIds?: string[];
    educationLevel?: 'primary' | 'jss' | 'sss';
    classes?: string[];
    transliterationSupported?: boolean;
  }): LanguageCapabilityRecord {
    const code = input.languageId.trim().toLowerCase();
    if (!/^[a-z]{2,3}(-[a-z0-9]{2,8})?$/.test(code)) {
      throw new Error(`Invalid language identifier '${input.languageId}'.`);
    }
    const hasOfficial = Boolean(input.authoritativeSubjectIds && input.authoritativeSubjectIds.length > 0);
    const record: LanguageCapabilityRecord = {
      languageId: code,
      name: input.name.trim(),
      nativeName: (input.nativeName || input.name).trim(),
      locale: input.locale.trim(),
      nativeScript: input.nativeScript.trim(),
      writingDirection: input.writingDirection,
      associatedCurriculumSubjects: [...(input.associatedCurriculumSubjects || [`${input.name.trim()} Language`])],
      supportedGenerationOperations: input.transliterationSupported
        ? ['native_generation', 'translation', 'transliteration']
        : ['native_generation', 'translation'],
      translationSupported: true,
      transliterationSupported: Boolean(input.transliterationSupported),
      supportedTransliterationPairs: [],
      aiGenerationSupported: true,
      curriculumAvailability: {
        overallStatus: hasOfficial ? 'official_independent' : 'missing_curriculum',
        byLevel: hasOfficial && input.educationLevel
          ? [
              {
                educationLevel: input.educationLevel,
                classes: input.classes || [],
                availabilityStatus: 'official_independent',
                authoritativeSubjectIds: [...(input.authoritativeSubjectIds || [])],
                sourceNote: 'Dynamically discovered from authoritative curriculum repository.'
              }
            ]
          : [],
        notes: hasOfficial
          ? 'Discovered from authoritative curriculum repository; requires linguistic and educational validation before full release.'
          : 'Registered language capability without indexed authoritative curriculum.'
      },
      linguisticValidationStatus: 'pending_review',
      educationalValidationStatus: 'pending_review',
      productionReadiness: hasOfficial ? 'beta_pending_linguistic_review' : 'curriculum_unavailable',
      discoveredDynamically: true
    };
    this.records.set(code, record);
    return structuredClone(record);
  }

  /**
   * Scans authoritative curriculum subject records for declared `languageCode` metadata
   * and registers any additional languages not yet in the baseline registry.
   */
  discoverLanguagesFromCurriculumSubjects(
    subjects: ReadonlyArray<{
      id: string;
      name: string;
      level?: string;
      targetGrades?: string[];
      languageCode?: string;
      languageName?: string;
      locale?: string;
      nativeScript?: string;
      writingDirection?: WritingDirection;
    }>
  ): LanguageCapabilityRecord[] {
    const newlyDiscovered: LanguageCapabilityRecord[] = [];
    for (const subj of subjects) {
      if (!subj.languageCode) continue;
      const code = this.normalizeLanguageCode(subj.languageCode);
      if (!code || this.records.has(code)) continue;
      const level = subj.level === 'primary' || subj.level === 'jss' || subj.level === 'sss' ? subj.level : 'jss';
      const created = this.registerDiscoveredLanguage({
        languageId: code,
        name: subj.languageName || subj.name,
        locale: subj.locale || code,
        nativeScript: subj.nativeScript || 'Latin',
        writingDirection: subj.writingDirection || 'ltr',
        associatedCurriculumSubjects: [subj.name],
        authoritativeSubjectIds: [subj.id],
        educationLevel: level,
        classes: subj.targetGrades || []
      });
      newlyDiscovered.push(created);
    }
    return newlyDiscovered;
  }

  /**
   * Infers the intrinsic subject language for a curriculum subject name.
   * Crucially: Islamic Religious Studies is taught in English with Quranic/Hadith quotations
   * and is NOT misclassified as an independent Arabic Language curriculum.
   */
  inferSubjectLanguage(subjectName: string): LanguageCode {
    const lower = (subjectName || '').trim().toLowerCase();
    if (/\byoruba\b|èdè\s*yorùbá|ede\s*yoruba/.test(lower)) return 'yo';
    if (/\bigbo\b|asụsụ\s*igbo|asusu\s*igbo/.test(lower)) return 'ig';
    if (/\bhausa\b|harshen\s*hausa/.test(lower)) return 'ha';
    if (/\bfrench\b|français|francais/.test(lower)) return 'fr';
    if (/\barabic\b|العربية/.test(lower) && !/islamic\s+religious|irs\b/.test(lower)) return 'ar';
    return 'en';
  }

  resolveLanguageContext(
    input?: Partial<LanguageMetadataContext> & {
      language?: string;
      targetLanguage?: string;
      subjectName?: string;
    }
  ): LanguageMetadataContext {
    const inferredSubjectLang = input?.subjectName
      ? this.inferSubjectLanguage(input.subjectName)
      : 'en';
    const subjectLanguage =
      this.normalizeLanguageCode(input?.subjectLanguage) || inferredSubjectLang;
    const outputLanguage =
      this.normalizeLanguageCode(input?.outputLanguage || input?.targetLanguage || input?.language) ||
      subjectLanguage ||
      'en';
    const sourceLanguage =
      this.normalizeLanguageCode(input?.sourceLanguage) || subjectLanguage || 'en';
    const inputLanguage = this.normalizeLanguageCode(input?.inputLanguage) || 'en';
    const operation: MultilingualOperation =
      input?.operation === 'translation' || input?.operation === 'transliteration'
        ? input.operation
        : 'native_generation';

    const outRecord = this.getLanguage(outputLanguage);
    const writingDirection: WritingDirection =
      input?.writingDirection || outRecord?.writingDirection || (outputLanguage === 'ar' ? 'rtl' : 'ltr');
    const locale = input?.locale || outRecord?.locale || (outputLanguage === 'en' ? 'en-NG' : outputLanguage);

    return {
      subjectLanguage,
      sourceLanguage,
      outputLanguage,
      inputLanguage,
      operation,
      ...(input?.sourceScript ? { sourceScript: input.sourceScript } : {}),
      ...(input?.targetScript ? { targetScript: input.targetScript } : {}),
      writingDirection,
      locale
    };
  }
}

export const centralLanguageRegistry = new CentralLanguageCapabilityRegistry();
