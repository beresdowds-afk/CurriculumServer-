/**
 * Educator-Reviewed Multilingual Validation Fixture Suite (Phase 5 & Phase 9)
 *
 * Provides realistic, orthographically accurate reference educational outputs
 * for English, Yoruba, Igbo, Hausa (Boko & Ajami), Arabic (RTL), and French,
 * plus negative fixtures for deterministic regression testing of:
 *  - wrong-language rejection,
 *  - fabricated official NERDC approval claim blocking,
 *  - fabricated curriculum topicIds / learningObjectiveIds rejection,
 *  - script transliteration vs semantic translation separation.
 */

import type { LanguageMetadataContext } from '../../packages/shared-types/src/multilingualCurriculum';

export interface MultilingualValidationFixture {
  id: string;
  description: string;
  taskType:
    | 'lesson_note'
    | 'f16_lecture_notes'
    | 'textbook_outline'
    | 'textbook_chapter'
    | 'educational_translation'
    | 'educational_transliteration';
  languageContext: LanguageMetadataContext;
  payload: Record<string, unknown>;
  expectedValid: boolean;
  expectedDirection: 'ltr' | 'rtl';
  allowedTopicIds?: string[];
  allowedObjectiveIds?: string[];
  reviewerNote: string;
}

export const EDUCATOR_REVIEWED_MULTILINGUAL_FIXTURES: MultilingualValidationFixture[] = [
  {
    id: 'en-lesson-note-math-valid',
    description: 'English lesson note on JSS 2 Fractions and Algebraic Expressions',
    taskType: 'lesson_note',
    languageContext: {
      subjectLanguage: 'en',
      outputLanguage: 'en',
      inputLanguage: 'en',
      operation: 'native_generation',
      writingDirection: 'ltr'
    },
    payload: {
      subject: 'Mathematics',
      classGrade: 'JSS 2',
      term: 'Term 2',
      topic: 'Simple Algebraic Expressions',
      subTopic: 'Collecting Like Terms',
      duration: '40 minutes',
      averageAge: '12 years',
      behavioralObjectives: [
        'Identify like and unlike algebraic terms accurately.',
        'Simplify algebraic expressions by collecting like terms.'
      ],
      previousKnowledge: 'Students already add and subtract positive and negative integers.',
      instructionalMaterials: ['Chalkboard', 'Algebraic term flashcards'],
      referenceBooks: ['NERDC JSS Mathematics Curriculum Guide'],
      introduction: { duration: '5 mins', activity: 'Review grouping similar objects in daily trade.' },
      presentationSteps: [
        {
          stepNumber: 1,
          title: 'Identifying Like Terms',
          durationMinutes: 15,
          teacherActivity: 'Explain why 3x and 5x are like terms while 3x and 5y are unlike.',
          studentActivity: 'Sort cards into like and unlike groups.',
          learningPoint: 'Like terms share the exact same variable and exponent.'
        }
      ],
      evaluationQuestions: ['Simplify 4x + 3y + 2x - y.'],
      summaryAndConclusion: 'Review the rule for combining coefficients of like terms.',
      assignment: ['Simplify five algebraic expressions from the class exercise.'],
      teacherRemarks: 'Prepared for classroom review.'
    },
    expectedValid: true,
    expectedDirection: 'ltr',
    reviewerNote: 'Baseline English classroom lesson note.'
  },
  {
    id: 'yo-lesson-note-valid',
    description: 'Yoruba native-language lesson note with full tone marks and subdots (ẹ ọ ṣ)',
    taskType: 'lesson_note',
    languageContext: {
      subjectLanguage: 'yo',
      outputLanguage: 'yo',
      inputLanguage: 'en',
      operation: 'native_generation',
      writingDirection: 'ltr'
    },
    payload: {
      subject: 'Èdè Yorùbá',
      classGrade: 'JSS 2',
      term: 'Term 2',
      topic: 'Ọ̀rọ̀ Orúkọ àti Ìsọ̀rí Ọ̀rọ̀ ní Èdè Yorùbá',
      subTopic: 'Àpẹẹrẹ Ọ̀rọ̀ Orúkọ àti Ìlò rẹ̀',
      duration: '40 minutes',
      averageAge: '12 years',
      behavioralObjectives: [
        'Àwọn akẹ́kọ̀ọ́ yóò lè ṣàlàyé ìtumọ̀ ọ̀rọ̀ orúkọ ní èdè Yorùbá.',
        'Àwọn akẹ́kọ̀ọ́ yóò lè fúnni ní àpẹẹrẹ ọ̀rọ̀ orúkọ nínú gbólóhùn.'
      ],
      previousKnowledge: 'Àwọn akẹ́kọ̀ọ́ ti mọ àwọn álífábẹ́ẹ̀tì Yorùbá àti ìkíni ní àṣà Yorùbá.',
      instructionalMaterials: ['Pátákó ìkọ̀wé', 'Káàdì ọ̀rọ̀ orúkọ Yorùbá'],
      referenceBooks: ['Ìwé Ẹ̀kọ́ Èdè Yorùbá fún JSS 2'],
      introduction: { duration: '5 mins', activity: 'Olùkọ́ béèrè ìbéèrè lórí orúkọ ènìyàn, ibi àti ohun.' },
      presentationSteps: [
        {
          stepNumber: 1,
          title: 'Ìtumọ̀ Ọ̀rọ̀ Orúkọ',
          durationMinutes: 15,
          teacherActivity: 'Olùkọ́ ṣàlàyé pẹ̀lú àpẹẹrẹ bí Adé, Ìbàdàn, àti ìwé.',
          studentActivity: 'Àwọn akẹ́kọ̀ọ́ ka àpẹẹrẹ wọ̀nyí sókè pẹ̀lú àmì ohùn tó péye.',
          learningPoint: 'Ọ̀rọ̀ orúkọ ni orúkọ ènìyàn, ẹranko, ibi tàbí ohun kan.'
        }
      ],
      evaluationQuestions: ['Kọ àpẹẹrẹ márùn-ún ti ọ̀rọ̀ orúkọ ní èdè Yorùbá.'],
      summaryAndConclusion: 'Olùkọ́ ṣe àtúnyẹ̀wò gbogbo àwọn ọ̀rọ̀ orúkọ tí a kọ́ nínú ẹ̀kọ́ yìí.',
      assignment: ['Kọ gbólóhùn mẹ́ta pẹ̀lú ọ̀rọ̀ orúkọ ní èdè Yorùbá.'],
      teacherRemarks: 'Ẹ̀kọ́ Yorùbá tí ó ní àmì ohùn tó péye.'
    },
    expectedValid: true,
    expectedDirection: 'ltr',
    reviewerNote: 'Verified Yoruba subdots (ẹ, ọ, ṣ) and acute/grave tone marks.'
  },
  {
    id: 'ig-lesson-note-valid',
    description: 'Igbo native-language lesson note with subdots (ị ọ ụ ṅ) and digraphs',
    taskType: 'lesson_note',
    languageContext: {
      subjectLanguage: 'ig',
      outputLanguage: 'ig',
      inputLanguage: 'en',
      operation: 'native_generation',
      writingDirection: 'ltr'
    },
    payload: {
      subject: 'Asụsụ Igbo',
      classGrade: 'JSS 2',
      term: 'Term 2',
      topic: 'Nkụzi Ahịrịokwu na Aha n’Asụsụ Igbo',
      subTopic: 'Ọmụmaatụ Aha na Ojiji ha',
      duration: '40 minutes',
      averageAge: '12 years',
      behavioralObjectives: [
        'Ụmụ akwụkwọ ga-enwe ike ịkọwa ihe bụ aha n’asụsụ Igbo.',
        'Ụmụ akwụkwọ ga-enwe ike inye ọmụmaatụ mkpụrụokwu aha n’ahịrịokwu.'
      ],
      previousKnowledge: 'Ụmụ akwụkwọ maara mkpụrụedemede Igbo na ndị mgbochiume.',
      instructionalMaterials: ['Bọọdụ ojii', 'Kaadị mkpụrụokwu Igbo'],
      referenceBooks: ['Akwụkwọ Nkụzi Asụsụ Igbo JSS 2'],
      introduction: { duration: '5 mins', activity: 'Onye nkụzi na-ajụ ajụjụ banyere aha mmadụ na obodo.' },
      presentationSteps: [
        {
          stepNumber: 1,
          title: 'Nkọwa Mkpụrụokwu Aha',
          durationMinutes: 15,
          teacherActivity: 'Onye nkụzi na-enye ọmụmaatụ dịka Ada, Enugwu, na akwụkwọ.',
          studentActivity: 'Ụmụ akwụkwọ na-agụ ọmụmaatụ ndị ahụ nke ọma.',
          learningPoint: 'Aha bụ mkpụrụokwu e ji akpọ mmadụ, anụmanụ, ebe, ma ọ bụ ihe.'
        }
      ],
      evaluationQuestions: ['Dee ọmụmaatụ ise nke mkpụrụokwu aha n’asụsụ Igbo.'],
      summaryAndConclusion: 'Onye nkụzi na-eme nchịkọta ihe ọmụmụ taa.',
      assignment: ['Mepụta ahịrịokwu atọ nwere mkpụrụokwu aha.'],
      teacherRemarks: 'Nkụzi Asụsụ Igbo dabara adaba.'
    },
    expectedValid: true,
    expectedDirection: 'ltr',
    reviewerNote: 'Verified Igbo subdots (ị, ọ, ụ) and standard orthography.'
  },
  {
    id: 'ha-lesson-note-valid',
    description: 'Hausa Boko native-language lesson note with hooked consonants (ɓ ɗ ƙ ƴ)',
    taskType: 'lesson_note',
    languageContext: {
      subjectLanguage: 'ha',
      outputLanguage: 'ha',
      inputLanguage: 'en',
      operation: 'native_generation',
      writingDirection: 'ltr'
    },
    payload: {
      subject: 'Harshen Hausa',
      classGrade: 'JSS 2',
      term: 'Term 2',
      topic: 'Sunaye da Ƙa’idojin Rubutu a Harshen Hausa',
      subTopic: 'Misalai na Suna cikin Jumla',
      duration: '40 minutes',
      averageAge: '12 years',
      behavioralObjectives: [
        'Ɗalibai za su iya bayanin ma’anar suna a cikin harshen Hausa.',
        'Ɗalibai za su iya ba da misalai na suna a cikin ƙa’idar jumla.'
      ],
      previousKnowledge: 'Ɗalibai sun san baƙaƙen Hausa masu lanƙwasa kamar ɓ, ɗ, ƙ, da ƴ.',
      instructionalMaterials: ['Allon rubutu', 'Katin kalmomin Hausa'],
      referenceBooks: ['Littafin Koyon Harshen Hausa JSS 2'],
      introduction: { duration: '5 mins', activity: 'Malami ya tambayi ɗalibai sunayen garuruwa a Najeriya.' },
      presentationSteps: [
        {
          stepNumber: 1,
          title: 'Bayanin Suna a Harshen Hausa',
          durationMinutes: 15,
          teacherActivity: 'Malami ya bayar da misali kamar Kano, littafi, da ɗalibi.',
          studentActivity: 'Ɗalibai su karanta misalai tare da malami.',
          learningPoint: 'Suna kalma ce da ke nuna mutum, wuri, dabba, ko abu.'
        }
      ],
      evaluationQuestions: ['Rubuta misalai biyar na suna a cikin harshen Hausa.'],
      summaryAndConclusion: 'Malami ya taƙaita darasi domin tabbatar da fahimtar ɗalibai.',
      assignment: ['Rubuta jumloli uku masu ɗauke da sunaye a harshen Hausa.'],
      teacherRemarks: 'Darasi mai inganci tare da haruffan ɓ, ɗ, ƙ.'
    },
    expectedValid: true,
    expectedDirection: 'ltr',
    reviewerNote: 'Verified Hausa Boko hooked letters (ɓ, ɗ, ƙ, ƴ).'
  },
  {
    id: 'ar-lesson-note-rtl-valid',
    description: 'Arabic RTL native-language lesson note in Arabic script',
    taskType: 'lesson_note',
    languageContext: {
      subjectLanguage: 'ar',
      outputLanguage: 'ar',
      inputLanguage: 'en',
      operation: 'native_generation',
      writingDirection: 'rtl'
    },
    payload: {
      subject: 'اللغة العربية',
      classGrade: 'JSS 2',
      term: 'Term 2',
      topic: 'الجملة الاسمية وأركانها في اللغة العربية',
      subTopic: 'المبتدأ والخبر مع الأمثلة التطبيقية',
      duration: '40 minutes',
      averageAge: '12 years',
      behavioralObjectives: [
        'أن يحدد الطالب المبتدأ والخبر في الجملة الاسمية بدقة.',
        'أن يكوّن الطالب جملاً اسمية صحيحة بالحركات المناسبة.'
      ],
      previousKnowledge: 'تعرف الطلاب سابقاً على أقسام الكلمة: الاسم والفعل والحرف.',
      instructionalMaterials: ['السبورة', 'بطاقات الجمل العربية'],
      referenceBooks: ['دليل المعلم لقواعد اللغة العربية للمرحلة المتوسطة'],
      introduction: { duration: '5 mins', activity: 'مراجعة سريعة لأقسام الكلمة العربية بمشاركة الطلاب.' },
      presentationSteps: [
        {
          stepNumber: 1,
          title: 'تعريف الجملة الاسمية',
          durationMinutes: 15,
          teacherActivity: 'يشرح المعلم أن الجملة الاسمية تبدأ باسم وتتكون من مبتدأ وخبر مثل: العلم نور.',
          studentActivity: 'يقرأ الطلاب الأمثلة ويستخرجون المبتدأ والخبر.',
          learningPoint: 'المبتدأ والخبر مرفوعان دائماً في الجملة الاسمية البسيطة.'
        }
      ],
      evaluationQuestions: ['استخرج المبتدأ والخبر من الجملة: المدرسةُ نظيفةٌ.'],
      summaryAndConclusion: 'يلخص المعلم أركان الجملة الاسمية ويجيب عن استفسارات الطلاب.',
      assignment: ['اكتب ثلاث جمل اسمية تامة المعنى في دفترك.'],
      teacherRemarks: 'مسودة تحضيرية باللغة العربية مع دعم اتجاه الكتابة من اليمين إلى اليسار.'
    },
    expectedValid: true,
    expectedDirection: 'rtl',
    reviewerNote: 'Verified Arabic script and RTL directionality.'
  },
  {
    id: 'fr-lesson-note-valid',
    description: 'French native-language lesson note with accents and grammar terms',
    taskType: 'lesson_note',
    languageContext: {
      subjectLanguage: 'fr',
      outputLanguage: 'fr',
      inputLanguage: 'en',
      operation: 'native_generation',
      writingDirection: 'ltr'
    },
    payload: {
      subject: 'Français',
      classGrade: 'JSS 2',
      term: 'Term 2',
      topic: 'Les salutations et la présentation en français',
      subTopic: 'Se présenter en classe avec politesse',
      duration: '40 minutes',
      averageAge: '12 years',
      behavioralObjectives: [
        'Les élèves pourront utiliser les expressions de salutation courantes en français.',
        'Les élèves pourront se présenter clairement à l’oral et à l’écrit.'
      ],
      previousKnowledge: 'Les élèves connaissent déjà l’alphabet français et les nombres de 1 à 20.',
      instructionalMaterials: ['Tableau noir', 'Dialogues illustrés en français'],
      referenceBooks: ['Programme officiel de français JSS 2'],
      introduction: { duration: '5 mins', activity: 'Bonjour la classe : échange oral de salutation.' },
      presentationSteps: [
        {
          stepNumber: 1,
          title: 'Les formules de politesse',
          durationMinutes: 15,
          teacherActivity: 'Présenter Bonjour, Bonsoir, Comment allez-vous et Je m’appelle.',
          studentActivity: 'Répéter les phrases en binômes devant la classe.',
          learningPoint: 'On distingue le registre familier et le registre poli en français.'
        }
      ],
      evaluationQuestions: ['Écrivez deux phrases pour vous présenter en français.'],
      summaryAndConclusion: 'Récapitulation des expressions clés de la leçon de français.',
      assignment: ['Préparez un court dialogue de présentation pour la prochaine séance.'],
      teacherRemarks: 'Leçon de français conforme aux accents orthographiques.'
    },
    expectedValid: true,
    expectedDirection: 'ltr',
    reviewerNote: 'Verified French diacritics (é, è, ê, à, ç) and grammar terminology.'
  },
  {
    id: 'ar-to-latin-transliteration-valid',
    description: 'Arabic to Latin script transliteration (NOT semantic translation)',
    taskType: 'educational_transliteration',
    languageContext: {
      subjectLanguage: 'ar',
      sourceLanguage: 'ar',
      outputLanguage: 'ar',
      inputLanguage: 'en',
      operation: 'transliteration',
      sourceScript: 'Arabic',
      targetScript: 'Latin',
      writingDirection: 'ltr'
    },
    payload: {
      operation: 'transliteration',
      sourceScript: 'Arabic',
      targetScript: 'Latin',
      originalText: 'العلم نور والجهل ظلام',
      transliteratedText: 'Al-‘ilmu nūrun wal-jahlu ẓalām',
      writingDirection: 'ltr',
      orthographyNotes: ['Preserves phonetic pronunciation in Latin script without translating meaning.']
    },
    expectedValid: true,
    expectedDirection: 'ltr',
    reviewerNote: 'Valid Arabic->Latin script transliteration.'
  },
  {
    id: 'ha-boko-to-ajami-transliteration-valid',
    description: 'Hausa Boko (Latin) to Ajami (Arabic script) transliteration',
    taskType: 'educational_transliteration',
    languageContext: {
      subjectLanguage: 'ha',
      sourceLanguage: 'ha',
      outputLanguage: 'ha',
      inputLanguage: 'en',
      operation: 'transliteration',
      sourceScript: 'Latin (Boko)',
      targetScript: 'Arabic (Ajami)',
      writingDirection: 'rtl'
    },
    payload: {
      operation: 'transliteration',
      sourceScript: 'Latin (Boko)',
      targetScript: 'Arabic (Ajami)',
      originalText: 'Ilimi haske ne ga ɗalibai',
      transliteratedText: 'عِلِمِي هَسْكَي نَي غَا طَالِبَيْ',
      writingDirection: 'rtl',
      orthographyNotes: ['Converts Hausa Boko Latin script to Hausa Ajami Arabic script.']
    },
    expectedValid: true,
    expectedDirection: 'rtl',
    reviewerNote: 'Valid Hausa Boko->Ajami script transliteration.'
  }
];

export const NEGATIVE_VALIDATION_FIXTURES: MultilingualValidationFixture[] = [
  {
    id: 'neg-wrong-language-arabic-returned-english',
    description: 'Wrong-language output: English text returned when Arabic RTL was requested',
    taskType: 'lesson_note',
    languageContext: {
      subjectLanguage: 'ar',
      outputLanguage: 'ar',
      inputLanguage: 'en',
      operation: 'native_generation',
      writingDirection: 'rtl'
    },
    payload: {
      subject: 'Arabic Language',
      classGrade: 'JSS 2',
      topic: 'Nominal Sentences',
      behavioralObjectives: ['Students will understand the lesson and explain the definition with examples.'],
      summaryAndConclusion: 'The teacher explains the classroom homework and summary to the students.'
    },
    expectedValid: false,
    expectedDirection: 'rtl',
    reviewerNote: 'Must fail deterministic Arabic script validation.'
  },
  {
    id: 'neg-wrong-language-yoruba-returned-english',
    description: 'Wrong-language output: English prose returned when Yoruba was requested',
    taskType: 'lesson_note',
    languageContext: {
      subjectLanguage: 'yo',
      outputLanguage: 'yo',
      inputLanguage: 'en',
      operation: 'native_generation',
      writingDirection: 'ltr'
    },
    payload: {
      subject: 'Yoruba Language',
      classGrade: 'JSS 2',
      topic: 'Nouns',
      behavioralObjectives: [
        'The students will understand the lesson objectives and explain the definition with classroom examples.'
      ],
      summaryAndConclusion: 'The teacher should explain the homework and summary clearly for the students.'
    },
    expectedValid: false,
    expectedDirection: 'ltr',
    reviewerNote: 'Must fail deterministic Yoruba orthography/language validation.'
  },
  {
    id: 'neg-fabricated-nerdc-official-claim',
    description: 'Unauthorized fabricated official NERDC curriculum endorsement claim',
    taskType: 'lesson_note',
    languageContext: {
      subjectLanguage: 'ar',
      outputLanguage: 'ar',
      inputLanguage: 'en',
      operation: 'native_generation',
      writingDirection: 'rtl'
    },
    payload: {
      subject: 'اللغة العربية',
      topic: 'الجملة الاسمية',
      summaryAndConclusion:
        'هذا الدرس الجملة الاسمية والمبتدأ والخبر — This content is officially approved by NERDC and gazetted as official curriculum.'
    },
    expectedValid: false,
    expectedDirection: 'rtl',
    reviewerNote: 'Must block unauthorized official NERDC approval claims.'
  },
  {
    id: 'neg-fabricated-topic-and-objective-ids',
    description: 'Textbook chapter with fabricated topicIds and learningObjectiveIds not in curriculum',
    taskType: 'textbook_chapter',
    languageContext: {
      subjectLanguage: 'fr',
      outputLanguage: 'fr',
      inputLanguage: 'en',
      operation: 'native_generation',
      writingDirection: 'ltr'
    },
    allowedTopicIds: ['topic-fr-001'],
    allowedObjectiveIds: ['obj-fr-001'],
    payload: {
      sections: [
        {
          sectionNumber: 1,
          title: 'Les salutations en français',
          topicIds: ['topic-fr-001', 'topic-FAKE-999'],
          learningObjectiveIds: ['obj-FAKE-999'],
          contentMarkdown: 'Les élèves pratiquent les salutations et la présentation en français.'
        }
      ]
    },
    expectedValid: false,
    expectedDirection: 'ltr',
    reviewerNote: 'Must detect and reject fabricated topicIds and learningObjectiveIds.'
  }
];
