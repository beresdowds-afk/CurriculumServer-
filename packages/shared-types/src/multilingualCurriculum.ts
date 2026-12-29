/**
 * Canonical Shared Contracts for Curriculum Server Multilingual Curriculum Intelligence,
 * Translation, Transliteration, and Educational Content Generation.
 *
 * Shared across Curriculum Server, Curriculum Flow school instances, and Teacher's Suite.
 */

export type WritingDirection = 'ltr' | 'rtl';

export type MultilingualOperation =
  | 'native_generation'
  | 'translation'
  | 'transliteration';

/**
 * Initial canonical language identifiers; the registry also allows additional ISO-639
 * codes discovered dynamically in the authoritative curriculum repository.
 */
export type CoreLanguageCode = 'en' | 'yo' | 'ig' | 'ha' | 'ar' | 'fr';
export type LanguageCode = CoreLanguageCode | (string & {});

export type CurriculumLanguageAvailabilityStatus =
  | 'official_independent'
  | 'combined_multilingual_record'
  | 'missing_curriculum';

export type ValidationReviewStatus =
  | 'validated'
  | 'pending_review'
  | 'in_review'
  | 'not_applicable';

export type LanguageProductionReadiness =
  | 'ready'
  | 'beta_pending_linguistic_review'
  | 'curriculum_unavailable';

export type ContentValidationTier =
  | 'machine_generated'
  | 'machine_validated'
  | 'linguistically_reviewed'
  | 'curriculum_approved';

export interface LanguageCurriculumCoverageRecord {
  educationLevel: 'primary' | 'jss' | 'sss';
  classes: string[];
  availabilityStatus: CurriculumLanguageAvailabilityStatus;
  authoritativeSubjectIds: string[];
  sourceNote: string;
}

export interface LanguageCapabilityRecord {
  languageId: LanguageCode;
  name: string;
  nativeName: string;
  locale: string;
  nativeScript: string;
  writingDirection: WritingDirection;
  associatedCurriculumSubjects: string[];
  supportedGenerationOperations: MultilingualOperation[];
  translationSupported: boolean;
  transliterationSupported: boolean;
  supportedTransliterationPairs: Array<{
    fromScript: string;
    toScript: string;
    label: string;
  }>;
  /** Distinguishes AI language generation capability from official curriculum availability. */
  aiGenerationSupported: boolean;
  curriculumAvailability: {
    overallStatus: CurriculumLanguageAvailabilityStatus;
    byLevel: LanguageCurriculumCoverageRecord[];
    notes: string;
  };
  linguisticValidationStatus: ValidationReviewStatus;
  educationalValidationStatus: ValidationReviewStatus;
  productionReadiness: LanguageProductionReadiness;
  discoveredDynamically?: boolean;
}

/**
 * Explicit multi-role language context carried on generation, retrieval, translation,
 * and transliteration requests.
 */
export interface LanguageMetadataContext {
  /** Language in which the curriculum subject itself is taught (e.g. 'yo' for Yoruba Language, 'en' for Mathematics). */
  subjectLanguage?: LanguageCode;
  /** Language of existing source material being translated or transliterated. */
  sourceLanguage?: LanguageCode;
  /** Requested language of generated educational output. */
  outputLanguage: LanguageCode;
  /** Language used for the teacher's instruction or voice transcript (defaults to 'en'). */
  inputLanguage?: LanguageCode;
  /** Operation mode: native_generation, translation, or transliteration. */
  operation: MultilingualOperation;
  /** Optional explicit source script for transliteration (e.g. 'Arabic', 'Latin'). */
  sourceScript?: string;
  /** Optional explicit target script for transliteration (e.g. 'Latin', 'Arabic'). */
  targetScript?: string;
  /** Writing direction derived from the Central Language Capability Registry. */
  writingDirection?: WritingDirection;
  /** BCP-47 locale derived from the Central Language Capability Registry. */
  locale?: string;
}

export interface MultilingualValidationCheckResult {
  passed: boolean;
  expectedLanguage: LanguageCode;
  expectedScript: string;
  expectedDirection: WritingDirection;
  detectedIndicators: string[];
  warnings: string[];
  errors: string[];
  validationTier: ContentValidationTier;
  requiresHumanLinguisticReview: boolean;
  officialCurriculumClaimDetected: boolean;
}

export interface EducationalTranslationOutput {
  operation: 'translation';
  sourceLanguage: LanguageCode;
  outputLanguage: LanguageCode;
  writingDirection: WritingDirection;
  originalText: string;
  translatedText: string;
  preservedTerminology: Array<{ sourceTerm: string; targetTerm: string }>;
  preservedCurriculumReferences: string[];
  classGrade?: string;
  subject?: string;
  validationTier: ContentValidationTier;
}

export interface EducationalTransliterationOutput {
  operation: 'transliteration';
  sourceLanguage: LanguageCode;
  outputLanguage: LanguageCode;
  sourceScript: string;
  targetScript: string;
  writingDirection: WritingDirection;
  originalText: string;
  transliteratedText: string;
  orthographyNotes: string[];
  validationTier: ContentValidationTier;
}

export interface ParsedEnglishVoiceInstruction {
  rawTranscript: string;
  inputLanguage: 'en';
  detectedClassGrade: string | null;
  detectedTerm: string | null;
  detectedSubject: string | null;
  detectedOutputLanguage: LanguageCode | null;
  requestedArtifacts: Array<'lesson_note' | 'textbook_chapter' | 'textbook_outline' | 'f16_lecture_notes' | 'assessment'>;
  operation: MultilingualOperation;
}
