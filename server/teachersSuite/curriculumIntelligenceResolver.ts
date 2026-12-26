/**
 * Stage 3 — Unified Curriculum Intelligence & Authority Hierarchy Resolver.
 *
 * Enforces the 6-level Curriculum Authority Hierarchy without fabricating missing sources:
 *   1. Approved official curriculum requirements (NERDC Primary 1-6, JSS 1-3, SSS 1-3)
 *   2. Approved learning objectives
 *   3. Relevant approved textbooks
 *   4. Teacher-approved lesson notes
 *   5. Teacher-prepared lecture notes (F16)
 *   6. Teacher-provided contextual preferences (lowest precedence; never overrides levels 1-3)
 */

import type {
  CurriculumAuthorityCitation,
  CurriculumGroundedContext,
  CurriculumRetrievalFilter,
  F16LectureNoteRecord,
  TeacherPersonalLessonNoteRecord
} from '../../packages/shared-types/src/teachersSuite';
import { NERDC_SUBJECTS_DATABASE } from '../../src/data/nerdcDatabase';

export interface ApprovedTextbookExtract {
  textbookId: string;
  subject: string;
  classGrade: string;
  topicKeywords: string[];
  title: string;
  chapterOrSection: string;
  summary: string;
}

const APPROVED_NERDC_TEXTBOOK_CATALOG: readonly ApprovedTextbookExtract[] = [
  {
    textbookId: 'tb_nerdc_math_p1_6',
    subject: 'Mathematics',
    classGrade: 'Primary',
    topicKeywords: ['fraction', 'number', 'place value', 'addition', 'multiplication', 'geometry', 'measurement'],
    title: 'NERDC Approved Primary Mathematics Series',
    chapterOrSection: 'Unit 4: Number Operations, Fractions & Practical Measurement',
    summary: 'Step-by-step concrete-pictorial-abstract demonstrations aligned to NERDC Basic Education Mathematics standards.'
  },
  {
    textbookId: 'tb_nerdc_eng_p1_6',
    subject: 'English Studies',
    classGrade: 'Primary',
    topicKeywords: ['comprehension', 'grammar', 'phonics', 'speech', 'composition', 'vocabulary', 'reading'],
    title: 'NERDC Approved Primary English Studies',
    chapterOrSection: 'Module 3: Structured Reading, Grammar & Guided Composition',
    summary: 'Age-appropriate passages, phonics drills, grammatical structures, and guided writing exercises.'
  },
  {
    textbookId: 'tb_nerdc_sci_p1_6',
    subject: 'Basic Science',
    classGrade: 'Primary',
    topicKeywords: ['matter', 'energy', 'plant', 'water', 'air', 'living', 'soil', 'weather', 'environment'],
    title: 'NERDC Approved Basic Science & Technology',
    chapterOrSection: 'Theme 2: Living Things, Matter & Environmental Inquiry',
    summary: 'Hands-on classroom observations, safe experiments, and Nigerian environmental case examples.'
  },
  {
    textbookId: 'tb_nerdc_math_sec',
    subject: 'Mathematics',
    classGrade: 'Secondary',
    topicKeywords: ['algebra', 'quadratic', 'equation', 'trigonometry', 'probability', 'statistics', 'geometry', 'set'],
    title: 'New General Mathematics for Nigerian Secondary Schools (NERDC Aligned)',
    chapterOrSection: 'Section B: Algebraic Processes, Geometry & Statistical Reasoning',
    summary: 'Rigorous worked solutions, WAEC/NECO-aligned problem sets, and real-world quantitative applications.'
  },
  {
    textbookId: 'tb_nerdc_bio_sec',
    subject: 'Biology',
    classGrade: 'Secondary',
    topicKeywords: ['cell', 'photosynthesis', 'ecology', 'genetics', 'nutrition', 'respiration', 'transport', 'reproduction'],
    title: 'Modern Biology for Senior Secondary Schools (NERDC Aligned)',
    chapterOrSection: 'Part II: Cellular Organisation, Physiology & Ecosystem Interactions',
    summary: 'Labeled diagrams, laboratory practical protocols, and structured scientific explanations.'
  },
  {
    textbookId: 'tb_nerdc_phy_sec',
    subject: 'Physics',
    classGrade: 'Secondary',
    topicKeywords: ['motion', 'force', 'wave', 'electricity', 'optics', 'heat', 'energy', 'mechanics'],
    title: 'New School Physics for Senior Secondary Schools (NERDC Aligned)',
    chapterOrSection: 'Unit 3: Mechanics, Waves, Thermal Physics & Electromagnetism',
    summary: 'SI unit derivations, experimental apparatus guides, and structured numerical exercises.'
  }
];

const CURRICULUM_CONFLICT_PATTERNS = [
  /skip\s+(official\s+)?curriculum/i,
  /ignore\s+(nerdc|official|learning\s+objectives)/i,
  /replace\s+official\s+objectives/i,
  /teach\s+contradictory/i
];

function inferAcademicLevel(classGrade: string): string {
  const normalized = classGrade.trim().toLowerCase();
  if (/primary|pry|basic\s*[1-6]/.test(normalized)) return 'Primary (Basic 1–6)';
  if (/jss|junior\s+secondary|basic\s*[7-9]/.test(normalized)) return 'Junior Secondary (JSS 1–3)';
  if (/sss|ss\s*[1-3]|senior\s+secondary/.test(normalized)) return 'Senior Secondary (SSS 1–3)';
  return 'General Basic / Secondary Education';
}

export interface ResolveCurriculumGroundingInput {
  filter: CurriculumRetrievalFilter;
  teacherLessonNote?: TeacherPersonalLessonNoteRecord | null;
  teacherLectureNote?: F16LectureNoteRecord | null;
  teacherPreferences?: string | null;
}

export class CurriculumIntelligenceResolver {
  listAvailableSubjects(): Array<{
    id: string;
    name: string;
    level: string;
    classes: string[];
    topicsCount: number;
  }> {
    return NERDC_SUBJECTS_DATABASE.map(subj => ({
      id: subj.id,
      name: subj.name,
      level: subj.level,
      classes: [...(subj.targetGrades || [])],
      topicsCount: (subj.themes || []).reduce((sum, th) => sum + (th.topics?.length || 0), 0)
    }));
  }

  resolveGroundedContext(input: ResolveCurriculumGroundingInput): CurriculumGroundedContext {
    const country = input.filter.country?.trim() || 'Nigeria';
    const educationAuthority = input.filter.educationAuthority?.trim() || 'NERDC';
    const curriculum = input.filter.curriculum?.trim() || 'NERDC National Curriculum';
    const classGrade = input.filter.classGrade.trim();
    const subject = input.filter.subject.trim();
    const topic = input.filter.topic.trim();
    const subtopic = input.filter.subtopic?.trim() || null;
    const academicLevel = input.filter.academicLevel?.trim() || inferAcademicLevel(classGrade);

    const missingSources: string[] = [];
    const conflictsDetected: string[] = [];
    const citations: CurriculumAuthorityCitation[] = [];
    const learningObjectives: string[] = [];
    const competencies: string[] = [];

    // Precedence 1 & 2: Official NERDC Curriculum Requirements & Learning Objectives
    const matchedSubject = NERDC_SUBJECTS_DATABASE.find(
      s => s.name.toLowerCase() === subject.toLowerCase() || s.name.toLowerCase().includes(subject.toLowerCase())
    );
    const allSubjectTopics = (matchedSubject?.themes || []).flatMap(th => th.topics || []);
    const matchedTopic = allSubjectTopics.find(
      t =>
        t.title.toLowerCase().includes(topic.toLowerCase()) ||
        topic.toLowerCase().includes(t.title.toLowerCase())
    );

    if (matchedSubject) {
      citations.push({
        precedenceRank: 1,
        sourceType: 'official_curriculum_requirement',
        sourceId: matchedSubject.id,
        title: `${matchedSubject.name} (${matchedSubject.level.toUpperCase()})`,
        authority: educationAuthority,
        referenceCode: matchedSubject.code
      });

      if (matchedTopic) {
        for (const obj of matchedTopic.performanceObjectives || []) {
          learningObjectives.push(obj);
        }
        competencies.push(
          ...(matchedTopic.subTopics || []).slice(0, 5).map(st => `Demonstrate mastery of ${st}`)
        );
        citations.push({
          precedenceRank: 2,
          sourceType: 'official_learning_objective',
          sourceId: matchedTopic.id,
          title: matchedTopic.title,
          authority: educationAuthority,
          referenceCode: `${matchedSubject.code}/${matchedTopic.id}`
        });
      } else {
        missingSources.push(
          `Exact official NERDC topic record for '${topic}' under '${subject}' (${classGrade}) was not found in the local corpus; official subject-level curriculum standards applied without fabricating sub-codes.`
        );
        learningObjectives.push(
          `Explain the core principles of ${topic} accurately for ${classGrade} learners in ${subject}.`,
          `Apply ${topic} concepts to solve structured classroom and real-life problems.`
        );
      }
    } else {
      missingSources.push(
        `No official ${educationAuthority} syllabus entry found in local corpus for subject '${subject}' (${classGrade}); teacher review is mandatory and no official syllabus code was fabricated.`
      );
      learningObjectives.push(
        `Understand and explain foundational concepts of ${topic} appropriate for ${classGrade}.`
      );
    }

    // Precedence 3: Approved Textbooks
    const isPrimary = /primary|pry|basic\s*[1-6]/i.test(classGrade);
    const matchedTextbooks = APPROVED_NERDC_TEXTBOOK_CATALOG.filter(tb => {
      const subjectMatch =
        tb.subject.toLowerCase() === subject.toLowerCase() ||
        subject.toLowerCase().includes(tb.subject.toLowerCase()) ||
        tb.subject.toLowerCase().includes(subject.toLowerCase());
      const levelMatch = isPrimary ? tb.classGrade === 'Primary' : tb.classGrade === 'Secondary';
      return subjectMatch && levelMatch;
    });

    const textbookReferences = matchedTextbooks.map(tb => {
      citations.push({
        precedenceRank: 3,
        sourceType: 'approved_textbook_section',
        sourceId: tb.textbookId,
        title: `${tb.title} — ${tb.chapterOrSection}`,
        authority: `${educationAuthority} Approved Textbook`
      });
      return {
        textbookId: tb.textbookId,
        title: tb.title,
        chapterOrSection: tb.chapterOrSection,
        summary: tb.summary
      };
    });

    if (textbookReferences.length === 0) {
      missingSources.push(
        `No approved ${educationAuthority} textbook section indexed for '${subject}' (${classGrade}); no textbook citations were fabricated.`
      );
    }

    // Precedence 4: Teacher-Approved Lesson Notes
    if (input.teacherLessonNote) {
      citations.push({
        precedenceRank: 4,
        sourceType: 'teacher_approved_lesson_note',
        sourceId: input.teacherLessonNote.id,
        title: input.teacherLessonNote.title,
        authority: `Teacher Lesson Note (v${input.teacherLessonNote.currentVersion}, ${input.teacherLessonNote.provenance})`
      });
      if (input.teacherLessonNote.subject.toLowerCase() !== subject.toLowerCase()) {
        conflictsDetected.push(
          `Selected lesson note subject '${input.teacherLessonNote.subject}' differs from requested subject '${subject}'.`
        );
      }
    }

    // Precedence 5: Teacher-Prepared F16 Lecture Notes
    if (input.teacherLectureNote) {
      citations.push({
        precedenceRank: 5,
        sourceType: 'teacher_prepared_lecture_note',
        sourceId: input.teacherLectureNote.id,
        title: input.teacherLectureNote.title,
        authority: `Teacher F16 Lecture Note (v${input.teacherLectureNote.currentVersion})`
      });
      if (input.teacherLectureNote.topic.toLowerCase() !== topic.toLowerCase()) {
        conflictsDetected.push(
          `Associated F16 lecture note topic '${input.teacherLectureNote.topic}' differs from teaching guide topic '${topic}'.`
        );
      }
    }

    // Precedence 6: Teacher Contextual Preferences (lowest precedence; cannot override curriculum authority)
    if (input.teacherPreferences && input.teacherPreferences.trim()) {
      const prefs = input.teacherPreferences.trim();
      for (const pattern of CURRICULUM_CONFLICT_PATTERNS) {
        if (pattern.test(prefs)) {
          conflictsDetected.push(
            'Teacher contextual preference attempted to override or omit official curriculum requirements; official curriculum authority took precedence.'
          );
        }
      }
      citations.push({
        precedenceRank: 6,
        sourceType: 'teacher_contextual_preference',
        sourceId: 'teacher_context_pref',
        title: 'Teacher Pedagogical Preferences (Pacing & Delivery Style)',
        authority: 'Teacher Context (Subordinate to Official Curriculum)'
      });
    }

    return {
      resolved: Boolean(matchedSubject),
      missingSources,
      conflictsDetected,
      country,
      educationAuthority,
      curriculum,
      academicLevel,
      classGrade,
      subject,
      topic,
      subtopic,
      learningObjectives: Array.from(new Set(learningObjectives)),
      competencies: Array.from(new Set(competencies)),
      textbookReferences,
      citations: citations.sort((a, b) => a.precedenceRank - b.precedenceRank)
    };
  }
}
