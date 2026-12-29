/**
 * Unified Teacher's Suite Content, Document Export (PDF), and F18 Curriculum Flow Bridge Service.
 *
 * Implements:
 *  - Stage 4: Personal Lesson Notes (explicit provenance: 'independent_personal' vs 'school_instance')
 *  - Stage 5: F16 Teacher Lecture Notes (curriculum-grounded, versioned, teacher-approved, AI Gateway orchestrated)
 *  - Stage 5: F17 Classroom Teaching Guide (14-section classroom delivery guide derived from Lesson Note + F16)
 *  - Stage 5: Genuine formatted PDF generation via jsPDF with SHA-256 checksums & owner-exclusive access
 *  - Stage 6: F18 Student Lecture Notes publication, withdrawal, republishing, strict student class/school
 *             isolation, access audit trail, and optional CMAG WhatsApp distribution channel.
 */

import { createHash, randomUUID } from 'node:crypto';
import type {
  CurriculumAuthorityCitation,
  CurriculumGroundedContext,
  CurriculumRetrievalFilter,
  F16LectureNoteRecord,
  F16LectureNoteSections,
  F17TeachingGuideRecord,
  F17TeachingGuideSections,
  F18StudentPublicationRecord,
  F18WhatsAppDistributionRecord,
  TeacherPersonalLessonNoteRecord,
  TeacherSuiteDocumentRecord,
  TeacherSuiteSecurityAuditEvent
} from '../../packages/shared-types/src/teachersSuite';
import type { WritingDirection } from '../../packages/shared-types/src/multilingualCurriculum';
import { assertSafePromptPayload, buildOrchestratedPrompt } from '../ai/promptOrchestrator';
import { validateAiResponse, validateMultilingualAiOutput } from '../ai/responseValidator';
import { centralLanguageRegistry } from '../curriculum/languageCapabilityRegistry';
import {
  renderMultilingualHtml,
  renderMultilingualMarkdown,
  renderMultilingualPdf,
  type MultilingualDocumentInput
} from '../documents/multilingualDocumentRenderer';
import {
  CurriculumIntelligenceResolver
} from './curriculumIntelligenceResolver';
import {
  F0TeacherAccessError,
  F0TeacherIdentityService,
  type VerifiedF0OwnerContext
} from './f0TeacherIdentityService';

export interface TeachersSuiteAiGeneratorPort {
  generateStructuredJson(input: {
    taskType: 'f16_lecture_notes' | 'f17_teaching_guide';
    ownerCsuid: string;
    workspaceId: string;
    systemInstruction: string;
    contents: string;
    responseSchema?: unknown;
  }): Promise<{ rawJson: string; tokensUsed: number; aiGatewayRequestId: string }>;
}

export interface F18WhatsAppDispatchPort {
  dispatchPublicationNotice(input: {
    tenantId: string;
    schoolId: string;
    classGrade: string;
    publicationId: string;
    title: string;
    subject: string;
    topic: string;
    recipients: Array<{ studentId: string; displayName: string; phoneE164: string }>;
    portalAccessSummary: string;
  }): Promise<{
    status: 'queued' | 'dispatched' | 'partially_failed' | 'failed';
    cmagMessageIds: string[];
  }>;
}

export interface StudentF18RequestContext {
  studentId: string;
  tenantId: string;
  schoolId: string;
  classGrade: string;
  academicSession: string;
}

export interface F18StudentAccessAuditEntry {
  auditId: string;
  timestamp: string;
  studentId: string;
  tenantId: string;
  schoolId: string;
  classGrade: string;
  academicSession: string;
  publicationId: string | null;
  outcome: 'allowed' | 'denied';
  reasonCode: string;
}

interface StoredDocumentPayload {
  record: TeacherSuiteDocumentRecord;
  buffer: Buffer;
}

export class TeachersSuiteContentError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly httpStatus = 400
  ) {
    super(message);
    this.name = 'TeachersSuiteContentError';
  }
}

function buildDeterministicF16Payload(
  grounded: CurriculumGroundedContext,
  lessonNote: TeacherPersonalLessonNoteRecord | null,
  teacherPreferences?: string | null
): F16LectureNoteSections {
  const objectives = grounded.learningObjectives.length
    ? grounded.learningObjectives
    : [
        `Define and explain the core principles of ${grounded.topic} for ${grounded.classGrade}.`,
        `Solve structured ${grounded.subject} problems based on ${grounded.topic}.`
      ];

  const curriculumRequirements = [
    `${grounded.educationAuthority} ${grounded.curriculum} — ${grounded.subject} (${grounded.classGrade})`,
    ...grounded.competencies.slice(0, 4)
  ];

  const primaryConceptHeading = grounded.subtopic
    ? `${grounded.topic}: ${grounded.subtopic}`
    : `Core Foundations of ${grounded.topic}`;

  const textbookSummary = grounded.textbookReferences[0]
    ? ` Aligned with ${grounded.textbookReferences[0].title} (${grounded.textbookReferences[0].chapterOrSection}).`
    : '';

  const lessonAlignmentNote = lessonNote
    ? ` Synthesized from teacher-approved lesson note "${lessonNote.title}" (v${lessonNote.currentVersion}).`
    : '';

  const preferenceNote = teacherPreferences?.trim()
    ? ` Delivery preference noted (subordinate to official curriculum): ${teacherPreferences.trim().slice(0, 180)}.`
    : '';

  return {
    overview: `Comprehensive teacher lecture notes for ${grounded.classGrade} ${grounded.subject} covering "${grounded.topic}" under ${grounded.educationAuthority} standards.${textbookSummary}${lessonAlignmentNote}${preferenceNote}`,
    curriculumRequirements,
    learningObjectives: objectives,
    keyConceptsAndExplanations: [
      {
        heading: primaryConceptHeading,
        explanation: `Introduces the official definitions, structural principles, and conceptual reasoning behind ${grounded.topic} tailored to ${grounded.classGrade} learners.`,
        workedExamples: [
          `Worked Example 1: Step-by-step classroom demonstration applying ${grounded.topic} to a familiar Nigerian everyday scenario.`,
          `Worked Example 2: Guided analytical breakdown connecting ${grounded.topic} to prior ${grounded.subject} knowledge.`
        ]
      },
      {
        heading: `Applied Problem Solving in ${grounded.topic}`,
        explanation: `Connects theoretical understanding of ${grounded.topic} to structured reasoning, avoiding common learner errors and reinforcing accurate terminology.`,
        workedExamples: [
          `Worked Example 3: Structured multi-step problem showing verification of each step against ${grounded.educationAuthority} expectations.`
        ]
      }
    ],
    classroomActivities: [
      `Think-Pair-Share: Students restate the key rule of ${grounded.topic} in their own words and test it on a starter prompt.`,
      `Board Walkthrough: Volunteer learners solve one structured item while peers verify each step.`
    ],
    guidedExercises: [
      {
        prompt: `Explain two key principles of ${grounded.topic} and illustrate one with a clear example.`,
        solutionHint: `Reference the official ${grounded.subject} definition and show step-by-step reasoning.`
      },
      {
        prompt: `Apply ${grounded.topic} to solve a practical ${grounded.classGrade} classroom problem.`,
        solutionHint: `Identify given values/facts first, apply the core method, and verify your final answer.`
      }
    ],
    assessmentQuestions: [
      {
        question: `State the main concept of ${grounded.topic} as taught in ${grounded.classGrade} ${grounded.subject}.`,
        expectedAnswer: `Accurate explanation matching the ${grounded.educationAuthority} learning objectives for ${grounded.topic}.`,
        bloomLevel: 'Remember / Understand'
      },
      {
        question: `Solve a structured application item on ${grounded.topic} and justify your method.`,
        expectedAnswer: `Correct step-by-step solution with clear justification of the chosen method.`,
        bloomLevel: 'Apply / Analyze'
      }
    ],
    summaryTakeaways: [
      `${grounded.topic} builds core ${grounded.subject} competence for ${grounded.classGrade}.`,
      `Always verify steps against official ${grounded.educationAuthority} definitions and worked examples.`
    ]
  };
}

function buildDeterministicF17Payload(
  grounded: CurriculumGroundedContext,
  durationMinutes: number,
  lessonNote: TeacherPersonalLessonNoteRecord | null,
  lectureNote: F16LectureNoteRecord | null
): F17TeachingGuideSections {
  const safeDuration = Math.max(20, Math.min(120, Math.round(durationMinutes || 40)));
  const introMin = Math.max(5, Math.round(safeDuration * 0.15));
  const coreMin = Math.max(10, Math.round(safeDuration * 0.35));
  const guidedMin = Math.max(8, Math.round(safeDuration * 0.25));
  const checkMin = Math.max(5, safeDuration - introMin - coreMin - guidedMin);

  const objectives = lectureNote?.sections.learningObjectives.length
    ? lectureNote.sections.learningObjectives
    : lessonNote?.learningObjectives.length
      ? lessonNote.learningObjectives
      : grounded.learningObjectives;

  return {
    lessonIntroduction: `Open the ${safeDuration}-minute ${grounded.classGrade} ${grounded.subject} lesson on "${grounded.topic}" by connecting a relatable everyday scenario to the day's learning targets.${lectureNote ? ` Grounded in approved F16 Lecture Note "${lectureNote.title}" (v${lectureNote.currentVersion}).` : ''}`,
    learningObjectives: objectives,
    priorKnowledgeCheck: [
      `Ask 2 rapid oral warm-up questions reviewing prerequisite ${grounded.subject} vocabulary before introducing ${grounded.topic}.`,
      `Check notebook readiness and invite 2 learners to summarize the previous lesson's takeaway.`
    ],
    teachingSequence: [
      {
        stage: '1. Warm-Up & Concept Hook',
        durationMinutes: introMin,
        teacherExplanation: `Present an everyday Nigerian context illustrating why ${grounded.topic} matters and state the exact lesson objectives on the board.`,
        instructionalMethod: 'Socratic questioning & visual hook',
        studentParticipation: 'Learners respond to starter prompts and predict the lesson principle.'
      },
      {
        stage: '2. Explicit Explanation & Modeling',
        durationMinutes: coreMin,
        teacherExplanation: `Walk systematically through the core explanations and worked examples from the F16 lecture notes for ${grounded.topic}, pausing to highlight key rules.`,
        instructionalMethod: 'Direct explicit instruction with board worked examples',
        studentParticipation: 'Learners copy structured notes, annotate key steps, and ask clarifying questions.'
      },
      {
        stage: '3. Guided Practice & Peer Verification',
        durationMinutes: guidedMin,
        teacherExplanation: `Facilitate structured pair exercises on ${grounded.topic}, circulating to diagnose errors early and prompt self-correction.`,
        instructionalMethod: 'Scaffolded pair practice & circulate-and-coach',
        studentParticipation: 'Learners work through guided exercises and compare steps with partners.'
      },
      {
        stage: '4. Formative Check & Consolidation',
        durationMinutes: checkMin,
        teacherExplanation: `Conduct a quick exit check covering the main learning objectives, address recurring misconceptions, and assign homework.`,
        instructionalMethod: 'Exit ticket & whole-class debrief',
        studentParticipation: 'Learners complete a 2-item mastery check and summarize key rules.'
      }
    ],
    classroomActivities: lectureNote?.sections.classroomActivities.length
      ? lectureNote.sections.classroomActivities
      : [`Guided board walkthrough and pair discussion on ${grounded.topic}.`],
    teachingResources: [
      `Chalkboard / whiteboard and coloured markers`,
      grounded.textbookReferences[0]
        ? `${grounded.textbookReferences[0].title} (${grounded.textbookReferences[0].chapterOrSection})`
        : `${grounded.educationAuthority} ${grounded.subject} curriculum syllabus`,
      `Teacher's F16 Lecture Notes & printed/board worked examples`
    ],
    workedExamplesAndDemonstrations: lectureNote?.sections.keyConceptsAndExplanations.flatMap(
      c => c.workedExamples
    ) || [`Board demonstration of core ${grounded.topic} procedure with step-by-step verification.`],
    formativeAssessmentChecks: [
      `Cold-call 3 learners across the room to explain why step 2 works in the worked example.`,
      `2-minute exit ticket verifying independent application of ${grounded.topic}.`
    ],
    differentiatedInstruction: {
      supportForStrugglingLearners: [
        `Provide a 3-step visual checklist on the board and pair struggling learners with structured prompts.`,
        `Break the first guided exercise into smaller sub-steps with immediate positive feedback.`
      ],
      extensionForAdvancedLearners: [
        `Challenge early finishers with a multi-step application item connecting ${grounded.topic} to a real-world scenario.`,
        `Invite advanced learners to formulate and verify a peer challenge question.`
      ]
    },
    commonMisconceptionsAndCorrections: [
      {
        misconception: `Learners confuse surface memorization of ${grounded.topic} with understanding the underlying rule.`,
        correctiveGuidance: `Contrast a correct worked example side-by-side with a common counter-example and ask learners to spot where the rule breaks.`
      },
      {
        misconception: `Learners skip intermediate justification steps under time pressure.`,
        correctiveGuidance: `Model clear line-by-line working on the board and award credit for intermediate reasoning during formative checks.`
      }
    ],
    lessonConclusion: `Recap the core takeaways of ${grounded.topic}, confirm each learning objective was addressed, and preview how the next lesson extends this foundation.`,
    homeworkAssignment: [
      `Complete 3 structured practice items on ${grounded.topic} showing full working.`,
      `Write a 3-sentence reflection explaining one real-life application of ${grounded.topic}.`
    ],
    learningOutcomeEvaluation: [
      `At least 80% of learners accurately complete the 2-item exit check aligned to ${grounded.educationAuthority} objectives.`,
      `Identify learners needing targeted 5-minute follow-up support at the start of the next period.`
    ]
  };
}

function renderEducationalPdf(input: {
  bannerLabel: string;
  title: string;
  subtitle: string;
  languageCode?: string;
  writingDirection?: WritingDirection;
  metadataRows: Array<[string, string]>;
  blocks: Array<{ heading: string; lines: string[] }>;
  citations: CurriculumAuthorityCitation[];
}): Buffer {
  return renderMultilingualPdf(input);
}

export class TeachersSuiteContentService {
  private readonly personalLessonNotes = new Map<string, TeacherPersonalLessonNoteRecord>();
  private readonly f16LectureNotes = new Map<string, F16LectureNoteRecord>();
  private readonly f17TeachingGuides = new Map<string, F17TeachingGuideRecord>();
  private readonly documents = new Map<string, StoredDocumentPayload>();
  private readonly f18Publications = new Map<string, F18StudentPublicationRecord>();
  private readonly f18WhatsAppDistributions = new Map<string, F18WhatsAppDistributionRecord[]>();
  private readonly f18StudentAccessAudits: F18StudentAccessAuditEntry[] = [];
  private readonly contentAuditEvents: TeacherSuiteSecurityAuditEvent[] = [];

  constructor(
    public readonly f0Identity: F0TeacherIdentityService,
    public readonly curriculumResolver: CurriculumIntelligenceResolver = new CurriculumIntelligenceResolver(),
    private readonly aiGeneratorPort?: TeachersSuiteAiGeneratorPort,
    private readonly whatsAppDispatchPort?: F18WhatsAppDispatchPort
  ) {}

  private recordContentAudit(event: Omit<TeacherSuiteSecurityAuditEvent, 'eventId' | 'timestamp'>): void {
    this.contentAuditEvents.push({
      eventId: `tsc_${randomUUID()}`,
      timestamp: new Date().toISOString(),
      ...event
    });
  }

  private verifyOwner(
    sessionToken: string,
    opts?: {
      targetWorkspaceId?: string | null;
      claimedCsuid?: string | null;
      claimedSubscriptionId?: string | null;
      requireActiveEntitlement?: boolean;
      allowExpiredReadOnly?: boolean;
      nowMs?: number;
    }
  ): VerifiedF0OwnerContext {
    return this.f0Identity.verifyExclusiveOwnerAccess({
      sessionToken,
      targetWorkspaceId: opts?.targetWorkspaceId,
      claimedCsuid: opts?.claimedCsuid,
      claimedSubscriptionId: opts?.claimedSubscriptionId,
      requireActiveEntitlement: opts?.requireActiveEntitlement ?? true,
      allowExpiredReadOnly: opts?.allowExpiredReadOnly ?? false,
      nowMs: opts?.nowMs
    });
  }

  // ---------------------------------------------------------------------------
  // STAGE 4: PERSONAL LESSON NOTES (INDEPENDENT PROVENANCE)
  // ---------------------------------------------------------------------------

  createPersonalLessonNote(
    sessionToken: string,
    input: {
      subject: string;
      classGrade: string;
      topic: string;
      subtopic?: string | null;
      title: string;
      learningObjectives: string[];
      contentMarkdown: string;
      schoolTenantId?: string | null;
      schoolId?: string | null;
      provenance?: 'independent_personal' | 'school_instance';
      languageCode?: string;
      writingDirection?: WritingDirection;
      targetWorkspaceId?: string | null;
      claimedCsuid?: string | null;
      nowMs?: number;
    }
  ): TeacherPersonalLessonNoteRecord {
    const owner = this.verifyOwner(sessionToken, {
      targetWorkspaceId: input.targetWorkspaceId,
      claimedCsuid: input.claimedCsuid,
      requireActiveEntitlement: true,
      nowMs: input.nowMs
    });

    const subject = String(input.subject || '').trim();
    const classGrade = String(input.classGrade || '').trim();
    const topic = String(input.topic || '').trim();
    const title = String(input.title || '').trim();
    if (!subject || !classGrade || !topic || !title) {
      throw new TeachersSuiteContentError(
        'INVALID_LESSON_NOTE',
        'subject, classGrade, topic, and title are required for a personal lesson note.',
        400
      );
    }

    const resolvedLang = centralLanguageRegistry.resolveLanguageContext({
      subjectName: subject,
      outputLanguage: input.languageCode
    });
    const languageCode = input.languageCode ? resolvedLang.outputLanguage : resolvedLang.subjectLanguage;
    const writingDirection: WritingDirection =
      input.writingDirection || centralLanguageRegistry.getWritingDirection(languageCode);

    const now = new Date(input.nowMs ?? Date.now()).toISOString();
    const record: TeacherPersonalLessonNoteRecord = {
      id: `pln_${randomUUID()}`,
      ownerCsuid: owner.csuid,
      workspaceId: owner.workspace.workspaceId,
      provenance: input.provenance === 'school_instance' ? 'school_instance' : 'independent_personal',
      schoolTenantId: input.schoolTenantId ?? null,
      schoolId: input.schoolId ?? null,
      subject,
      classGrade,
      topic,
      subtopic: input.subtopic?.trim() || null,
      title,
      learningObjectives: (input.learningObjectives || []).map(o => o.trim()).filter(Boolean),
      contentMarkdown: String(input.contentMarkdown || '').normalize('NFC').trim(),
      languageCode,
      writingDirection,
      status: 'draft',
      currentVersion: 1,
      createdAt: now,
      updatedAt: now
    };
    this.personalLessonNotes.set(record.id, record);
    return { ...record };
  }

  listPersonalLessonNotes(
    sessionToken: string,
    opts?: { targetWorkspaceId?: string | null; claimedCsuid?: string | null; nowMs?: number }
  ): TeacherPersonalLessonNoteRecord[] {
    const owner = this.verifyOwner(sessionToken, {
      ...opts,
      requireActiveEntitlement: false,
      allowExpiredReadOnly: true
    });
    return Array.from(this.personalLessonNotes.values())
      .filter(n => n.ownerCsuid === owner.csuid && n.workspaceId === owner.workspace.workspaceId)
      .map(n => ({ ...n }));
  }

  updatePersonalLessonNote(
    sessionToken: string,
    lessonNoteId: string,
    patch: {
      title?: string;
      learningObjectives?: string[];
      contentMarkdown?: string;
      nowMs?: number;
    }
  ): TeacherPersonalLessonNoteRecord {
    const owner = this.verifyOwner(sessionToken, { requireActiveEntitlement: true, nowMs: patch.nowMs });
    const existing = this.personalLessonNotes.get(lessonNoteId);
    if (!existing || existing.ownerCsuid !== owner.csuid) {
      throw new F0TeacherAccessError('F0_OWNER_MISMATCH_DENIED', 'Access denied.', 403);
    }
    if (patch.title !== undefined) existing.title = patch.title.trim();
    if (patch.learningObjectives !== undefined) {
      existing.learningObjectives = patch.learningObjectives.map(o => o.trim()).filter(Boolean);
    }
    if (patch.contentMarkdown !== undefined) existing.contentMarkdown = patch.contentMarkdown.trim();
    existing.currentVersion += 1;
    existing.updatedAt = new Date(patch.nowMs ?? Date.now()).toISOString();
    return { ...existing };
  }

  approvePersonalLessonNote(
    sessionToken: string,
    lessonNoteId: string,
    nowMs = Date.now()
  ): TeacherPersonalLessonNoteRecord {
    const owner = this.verifyOwner(sessionToken, { requireActiveEntitlement: true, nowMs });
    const existing = this.personalLessonNotes.get(lessonNoteId);
    if (!existing || existing.ownerCsuid !== owner.csuid) {
      throw new F0TeacherAccessError('F0_OWNER_MISMATCH_DENIED', 'Access denied.', 403);
    }
    existing.status = 'approved';
    existing.updatedAt = new Date(nowMs).toISOString();
    return { ...existing };
  }

  // ---------------------------------------------------------------------------
  // STAGE 5A: F16 TEACHER LECTURE NOTES (TEACHER'S SUITE EXCLUSIVE)
  // ---------------------------------------------------------------------------

  async generateF16LectureNote(
    sessionToken: string,
    input: {
      filter: CurriculumRetrievalFilter;
      sourceLessonNoteId?: string | null;
      teacherPreferences?: string | null;
      title?: string;
      targetWorkspaceId?: string | null;
      claimedCsuid?: string | null;
      claimedSubscriptionId?: string | null;
      nowMs?: number;
    }
  ): Promise<{ lectureNote: F16LectureNoteRecord; curriculumContext: CurriculumGroundedContext }> {
    const nowMs = input.nowMs ?? Date.now();
    const owner = this.verifyOwner(sessionToken, {
      targetWorkspaceId: input.targetWorkspaceId,
      claimedCsuid: input.claimedCsuid,
      claimedSubscriptionId: input.claimedSubscriptionId,
      requireActiveEntitlement: true,
      nowMs
    });

    let sourceLessonNote: TeacherPersonalLessonNoteRecord | null = null;
    if (input.sourceLessonNoteId) {
      const candidate = this.personalLessonNotes.get(input.sourceLessonNoteId);
      if (!candidate || candidate.ownerCsuid !== owner.csuid) {
        throw new F0TeacherAccessError('F0_OWNER_MISMATCH_DENIED', 'Access denied.', 403);
      }
      sourceLessonNote = candidate;
    }

    const curriculumContext = this.curriculumResolver.resolveGroundedContext({
      filter: input.filter,
      teacherLessonNote: sourceLessonNote,
      teacherPreferences: input.teacherPreferences
    });

    const resolvedLang = centralLanguageRegistry.resolveLanguageContext({
      subjectName: curriculumContext.subject,
      subjectLanguage: input.filter.subjectLanguage || curriculumContext.subjectLanguage,
      outputLanguage:
        input.filter.outputLanguage ||
        sourceLessonNote?.languageCode ||
        curriculumContext.outputLanguage,
      inputLanguage: input.filter.inputLanguage || 'en',
      operation: input.filter.operation || 'native_generation'
    });

    const promptPayload: Record<string, unknown> = {
      country: curriculumContext.country,
      educationAuthority: curriculumContext.educationAuthority,
      curriculum: curriculumContext.curriculum,
      academicLevel: curriculumContext.academicLevel,
      classGrade: curriculumContext.classGrade,
      subject: curriculumContext.subject,
      topic: curriculumContext.topic,
      subtopic: curriculumContext.subtopic || '',
      learningObjectives: curriculumContext.learningObjectives,
      textbookReferences: curriculumContext.textbookReferences,
      sourceLessonNoteTitle: sourceLessonNote?.title || '',
      sourceLessonNoteContent: sourceLessonNote?.contentMarkdown || '',
      teacherPreferences: input.teacherPreferences || '',
      languageContext: resolvedLang
    };
    assertSafePromptPayload(promptPayload);
    const orchestrated = buildOrchestratedPrompt(
      'f16_lecture_notes',
      promptPayload,
      {
        curriculumTopicsSummary: curriculumContext.learningObjectives.join('; ')
      },
      resolvedLang
    );

    let rawJson: string;
    let tokensUsed = 1850;
    let aiGatewayRequestId = `aigw_f16_${randomUUID().slice(0, 12)}`;

    if (this.aiGeneratorPort) {
      const result = await this.aiGeneratorPort.generateStructuredJson({
        taskType: 'f16_lecture_notes',
        ownerCsuid: owner.csuid,
        workspaceId: owner.workspace.workspaceId,
        systemInstruction: orchestrated.systemInstruction,
        contents: orchestrated.contents,
        responseSchema: orchestrated.responseSchema
      });
      rawJson = result.rawJson;
      tokensUsed = result.tokensUsed;
      aiGatewayRequestId = result.aiGatewayRequestId;
    } else {
      rawJson = JSON.stringify(
        buildDeterministicF16Payload(curriculumContext, sourceLessonNote, input.teacherPreferences)
      );
    }

    const validated = validateAiResponse('f16_lecture_notes', rawJson) as F16LectureNoteSections;
    const multilingualReport = this.aiGeneratorPort
      ? validateMultilingualAiOutput('f16_lecture_notes', validated, resolvedLang)
      : null;
    this.f0Identity.recordAiUsageForOwner(owner.csuid, tokensUsed, nowMs);

    const alignmentWarnings = [
      ...curriculumContext.missingSources,
      ...curriculumContext.conflictsDetected,
      ...(multilingualReport?.warnings || [])
    ];
    const alignmentScore = Math.max(60, 100 - alignmentWarnings.length * 10);
    const now = new Date(nowMs).toISOString();
    const title =
      input.title?.trim() || `${curriculumContext.subject} (${curriculumContext.classGrade}) — ${curriculumContext.topic}`;

    const record: F16LectureNoteRecord = {
      id: `f16_${randomUUID()}`,
      ownerCsuid: owner.csuid,
      workspaceId: owner.workspace.workspaceId,
      provenance: 'independent_personal',
      schoolTenantId: null,
      sourceLessonNoteId: sourceLessonNote?.id ?? null,
      country: curriculumContext.country,
      educationAuthority: curriculumContext.educationAuthority,
      curriculum: curriculumContext.curriculum,
      academicLevel: curriculumContext.academicLevel,
      classGrade: curriculumContext.classGrade,
      subject: curriculumContext.subject,
      topic: curriculumContext.topic,
      subtopic: curriculumContext.subtopic,
      languageCode: resolvedLang.outputLanguage,
      subjectLanguage: resolvedLang.subjectLanguage,
      writingDirection: resolvedLang.writingDirection,
      validationTier: multilingualReport?.validationTier || 'machine_generated',
      title,
      sections: validated,
      citations: curriculumContext.citations,
      alignmentWarnings,
      status: 'draft',
      publishableToF18: false,
      currentVersion: 1,
      versions: [
        {
          versionNumber: 1,
          title,
          sections: validated,
          authoringMode: 'ai_generated_pending_review',
          curriculumAlignmentScore: alignmentScore,
          alignmentWarnings,
          citations: curriculumContext.citations,
          aiGatewayRequestId,
          changeSummary: 'Initial curriculum-grounded F16 generation via Central AI Gateway',
          editedByCsuid: owner.csuid,
          createdAt: now
        }
      ],
      approvedAt: null,
      approvedByCsuid: null,
      aiGatewayRequestId,
      createdAt: now,
      updatedAt: now
    };

    this.f16LectureNotes.set(record.id, record);
    this.recordContentAudit({
      eventType: 'f16_generated',
      actorCsuid: owner.csuid,
      targetWorkspaceId: owner.workspace.workspaceId,
      targetTenantId: null,
      outcome: 'allowed',
      reasonCode: 'F16_GENERATED_VIA_CENTRAL_AI_GATEWAY',
      details: `Generated F16 lecture note '${record.id}' for ${record.subject} / ${record.topic} (${tokensUsed} tokens).`
    });

    return { lectureNote: structuredClone(record), curriculumContext };
  }

  editF16LectureNote(
    sessionToken: string,
    lectureNoteId: string,
    patch: {
      title?: string;
      sections?: Partial<F16LectureNoteSections>;
      changeSummary?: string;
      nowMs?: number;
    }
  ): F16LectureNoteRecord {
    const nowMs = patch.nowMs ?? Date.now();
    const owner = this.verifyOwner(sessionToken, { requireActiveEntitlement: true, nowMs });
    const record = this.f16LectureNotes.get(lectureNoteId);
    if (!record || record.ownerCsuid !== owner.csuid) {
      throw new F0TeacherAccessError('F0_OWNER_MISMATCH_DENIED', 'Access denied.', 403);
    }

    const nextTitle = patch.title?.trim() || record.title;
    const nextSections: F16LectureNoteSections = {
      ...record.sections,
      ...(patch.sections || {})
    };
    const nextVersion = record.currentVersion + 1;
    const now = new Date(nowMs).toISOString();

    record.title = nextTitle;
    record.sections = nextSections;
    record.currentVersion = nextVersion;
    record.status = 'in_review';
    // Any edit invalidates prior approval until teacher explicitly re-approves
    record.publishableToF18 = false;
    record.approvedAt = null;
    record.approvedByCsuid = null;
    record.updatedAt = now;
    record.versions.push({
      versionNumber: nextVersion,
      title: nextTitle,
      sections: nextSections,
      authoringMode: 'ai_assisted_teacher_edited',
      curriculumAlignmentScore: record.versions[record.versions.length - 1]?.curriculumAlignmentScore ?? 90,
      alignmentWarnings: [...record.alignmentWarnings],
      citations: [...record.citations],
      aiGatewayRequestId: record.aiGatewayRequestId,
      changeSummary: patch.changeSummary?.trim() || 'Teacher iterative revision',
      editedByCsuid: owner.csuid,
      createdAt: now
    });
    return structuredClone(record);
  }

  approveF16LectureNote(
    sessionToken: string,
    lectureNoteId: string,
    nowMs = Date.now()
  ): F16LectureNoteRecord {
    const owner = this.verifyOwner(sessionToken, { requireActiveEntitlement: true, nowMs });
    const record = this.f16LectureNotes.get(lectureNoteId);
    if (!record || record.ownerCsuid !== owner.csuid) {
      throw new F0TeacherAccessError('F0_OWNER_MISMATCH_DENIED', 'Access denied.', 403);
    }
    const now = new Date(nowMs).toISOString();
    record.status = 'approved';
    record.publishableToF18 = true;
    record.approvedAt = now;
    record.approvedByCsuid = owner.csuid;
    record.updatedAt = now;

    this.recordContentAudit({
      eventType: 'f16_approved',
      actorCsuid: owner.csuid,
      targetWorkspaceId: owner.workspace.workspaceId,
      targetTenantId: null,
      outcome: 'allowed',
      reasonCode: 'F16_TEACHER_APPROVED',
      details: `Approved F16 lecture note '${record.id}' v${record.currentVersion} for personal archive & authorized F18 publication.`
    });
    return structuredClone(record);
  }

  listF16LectureNotes(
    sessionToken: string,
    opts?: { targetWorkspaceId?: string | null; claimedCsuid?: string | null; nowMs?: number }
  ): F16LectureNoteRecord[] {
    const owner = this.verifyOwner(sessionToken, {
      ...opts,
      requireActiveEntitlement: false,
      allowExpiredReadOnly: true
    });
    return Array.from(this.f16LectureNotes.values())
      .filter(r => r.ownerCsuid === owner.csuid && r.workspaceId === owner.workspace.workspaceId)
      .map(r => structuredClone(r));
  }

  getF16LectureNote(
    sessionToken: string,
    lectureNoteId: string,
    opts?: { nowMs?: number }
  ): F16LectureNoteRecord {
    const owner = this.verifyOwner(sessionToken, {
      requireActiveEntitlement: false,
      allowExpiredReadOnly: true,
      nowMs: opts?.nowMs
    });
    const record = this.f16LectureNotes.get(lectureNoteId);
    if (!record || record.ownerCsuid !== owner.csuid) {
      throw new F0TeacherAccessError('F0_OWNER_MISMATCH_DENIED', 'Access denied.', 403);
    }
    return structuredClone(record);
  }

  // ---------------------------------------------------------------------------
  // STAGE 5B: F17 CLASSROOM TEACHING GUIDE (TEACHER'S SUITE EXCLUSIVE)
  // ---------------------------------------------------------------------------

  async generateF17TeachingGuide(
    sessionToken: string,
    input: {
      filter: CurriculumRetrievalFilter;
      sourceLessonNoteId?: string | null;
      sourceLectureNoteId?: string | null;
      durationMinutes?: number;
      teacherPreferences?: string | null;
      title?: string;
      nowMs?: number;
    }
  ): Promise<{ teachingGuide: F17TeachingGuideRecord; curriculumContext: CurriculumGroundedContext }> {
    const nowMs = input.nowMs ?? Date.now();
    const owner = this.verifyOwner(sessionToken, { requireActiveEntitlement: true, nowMs });

    let sourceLessonNote: TeacherPersonalLessonNoteRecord | null = null;
    if (input.sourceLessonNoteId) {
      const candidate = this.personalLessonNotes.get(input.sourceLessonNoteId);
      if (!candidate || candidate.ownerCsuid !== owner.csuid) {
        throw new F0TeacherAccessError('F0_OWNER_MISMATCH_DENIED', 'Access denied.', 403);
      }
      sourceLessonNote = candidate;
    }

    let sourceLectureNote: F16LectureNoteRecord | null = null;
    if (input.sourceLectureNoteId) {
      const candidate = this.f16LectureNotes.get(input.sourceLectureNoteId);
      if (!candidate || candidate.ownerCsuid !== owner.csuid) {
        throw new F0TeacherAccessError('F0_OWNER_MISMATCH_DENIED', 'Access denied.', 403);
      }
      sourceLectureNote = candidate;
    }

    const curriculumContext = this.curriculumResolver.resolveGroundedContext({
      filter: input.filter,
      teacherLessonNote: sourceLessonNote,
      teacherLectureNote: sourceLectureNote,
      teacherPreferences: input.teacherPreferences
    });

    // Inherit language from explicitly requested filter, or approved source F16 / Lesson Note without merging F17 into F16
    const inheritedOutputLanguage =
      input.filter.outputLanguage ||
      sourceLectureNote?.languageCode ||
      sourceLessonNote?.languageCode ||
      curriculumContext.outputLanguage;
    const resolvedLang = centralLanguageRegistry.resolveLanguageContext({
      subjectName: curriculumContext.subject,
      subjectLanguage:
        input.filter.subjectLanguage ||
        sourceLectureNote?.subjectLanguage ||
        curriculumContext.subjectLanguage,
      outputLanguage: inheritedOutputLanguage,
      inputLanguage: input.filter.inputLanguage || 'en',
      operation: input.filter.operation || 'native_generation'
    });

    const durationMinutes = Math.max(20, Math.min(120, Math.round(input.durationMinutes ?? 40)));
    const promptPayload: Record<string, unknown> = {
      country: curriculumContext.country,
      educationAuthority: curriculumContext.educationAuthority,
      classGrade: curriculumContext.classGrade,
      subject: curriculumContext.subject,
      topic: curriculumContext.topic,
      subtopic: curriculumContext.subtopic || '',
      durationMinutes,
      learningObjectives: curriculumContext.learningObjectives,
      sourceLessonNoteTitle: sourceLessonNote?.title || '',
      sourceLectureNoteTitle: sourceLectureNote?.title || '',
      sourceLectureNoteOverview: sourceLectureNote?.sections.overview || '',
      teacherPreferences: input.teacherPreferences || '',
      languageContext: resolvedLang
    };
    assertSafePromptPayload(promptPayload);
    const orchestrated = buildOrchestratedPrompt(
      'f17_teaching_guide',
      promptPayload,
      {
        curriculumTopicsSummary: curriculumContext.learningObjectives.join('; ')
      },
      resolvedLang
    );

    let rawJson: string;
    let tokensUsed = 1650;
    let aiGatewayRequestId = `aigw_f17_${randomUUID().slice(0, 12)}`;

    if (this.aiGeneratorPort) {
      const result = await this.aiGeneratorPort.generateStructuredJson({
        taskType: 'f17_teaching_guide',
        ownerCsuid: owner.csuid,
        workspaceId: owner.workspace.workspaceId,
        systemInstruction: orchestrated.systemInstruction,
        contents: orchestrated.contents,
        responseSchema: orchestrated.responseSchema
      });
      rawJson = result.rawJson;
      tokensUsed = result.tokensUsed;
      aiGatewayRequestId = result.aiGatewayRequestId;
    } else {
      rawJson = JSON.stringify(
        buildDeterministicF17Payload(curriculumContext, durationMinutes, sourceLessonNote, sourceLectureNote)
      );
    }

    const validated = validateAiResponse('f17_teaching_guide', rawJson) as F17TeachingGuideSections;
    const multilingualReport = this.aiGeneratorPort
      ? validateMultilingualAiOutput('f17_teaching_guide', validated, resolvedLang)
      : null;
    this.f0Identity.recordAiUsageForOwner(owner.csuid, tokensUsed, nowMs);

    const consistencyWarnings = [
      ...curriculumContext.missingSources,
      ...curriculumContext.conflictsDetected,
      ...(multilingualReport?.warnings || [])
    ];
    if (!sourceLessonNote && !sourceLectureNote) {
      consistencyWarnings.push(
        'Generated without an attached Lesson Note or F16 Lecture Note; attach approved sources for tighter classroom alignment.'
      );
    }

    const now = new Date(nowMs).toISOString();
    const title =
      input.title?.trim() ||
      `Teaching Guide: ${curriculumContext.subject} (${curriculumContext.classGrade}) — ${curriculumContext.topic}`;

    const record: F17TeachingGuideRecord = {
      id: `f17_${randomUUID()}`,
      ownerCsuid: owner.csuid,
      workspaceId: owner.workspace.workspaceId,
      provenance: 'independent_personal',
      sourceLessonNoteId: sourceLessonNote?.id ?? null,
      sourceLectureNoteId: sourceLectureNote?.id ?? null,
      classGrade: curriculumContext.classGrade,
      subject: curriculumContext.subject,
      topic: curriculumContext.topic,
      subtopic: curriculumContext.subtopic,
      languageCode: resolvedLang.outputLanguage,
      writingDirection: resolvedLang.writingDirection,
      validationTier: multilingualReport?.validationTier || 'machine_generated',
      title,
      durationMinutes,
      sections: validated,
      citations: curriculumContext.citations,
      consistencyWarnings,
      status: 'draft',
      currentVersion: 1,
      versions: [
        {
          versionNumber: 1,
          title,
          sections: validated,
          authoringMode: 'ai_generated_pending_review',
          consistencyWarnings,
          citations: curriculumContext.citations,
          aiGatewayRequestId,
          changeSummary: 'Initial classroom delivery guide generated via Central AI Gateway',
          editedByCsuid: owner.csuid,
          createdAt: now
        }
      ],
      approvedAt: null,
      approvedByCsuid: null,
      aiGatewayRequestId,
      createdAt: now,
      updatedAt: now
    };

    this.f17TeachingGuides.set(record.id, record);
    this.recordContentAudit({
      eventType: 'f17_generated',
      actorCsuid: owner.csuid,
      targetWorkspaceId: owner.workspace.workspaceId,
      targetTenantId: null,
      outcome: 'allowed',
      reasonCode: 'F17_GENERATED_VIA_CENTRAL_AI_GATEWAY',
      details: `Generated F17 Teaching Guide '${record.id}' for ${record.subject} / ${record.topic} (${durationMinutes} mins).`
    });
    return { teachingGuide: structuredClone(record), curriculumContext };
  }

  editF17TeachingGuide(
    sessionToken: string,
    guideId: string,
    patch: {
      title?: string;
      sections?: Partial<F17TeachingGuideSections>;
      changeSummary?: string;
      nowMs?: number;
    }
  ): F17TeachingGuideRecord {
    const nowMs = patch.nowMs ?? Date.now();
    const owner = this.verifyOwner(sessionToken, { requireActiveEntitlement: true, nowMs });
    const record = this.f17TeachingGuides.get(guideId);
    if (!record || record.ownerCsuid !== owner.csuid) {
      throw new F0TeacherAccessError('F0_OWNER_MISMATCH_DENIED', 'Access denied.', 403);
    }
    const nextTitle = patch.title?.trim() || record.title;
    const nextSections: F17TeachingGuideSections = {
      ...record.sections,
      ...(patch.sections || {})
    };
    const nextVersion = record.currentVersion + 1;
    const now = new Date(nowMs).toISOString();

    record.title = nextTitle;
    record.sections = nextSections;
    record.currentVersion = nextVersion;
    record.status = 'reviewed';
    record.updatedAt = now;
    record.versions.push({
      versionNumber: nextVersion,
      title: nextTitle,
      sections: nextSections,
      authoringMode: 'ai_assisted_teacher_edited',
      consistencyWarnings: [...record.consistencyWarnings],
      citations: [...record.citations],
      aiGatewayRequestId: record.aiGatewayRequestId,
      changeSummary: patch.changeSummary?.trim() || 'Teacher instructional revision',
      editedByCsuid: owner.csuid,
      createdAt: now
    });
    return structuredClone(record);
  }

  approveF17TeachingGuide(sessionToken: string, guideId: string, nowMs = Date.now()): F17TeachingGuideRecord {
    const owner = this.verifyOwner(sessionToken, { requireActiveEntitlement: true, nowMs });
    const record = this.f17TeachingGuides.get(guideId);
    if (!record || record.ownerCsuid !== owner.csuid) {
      throw new F0TeacherAccessError('F0_OWNER_MISMATCH_DENIED', 'Access denied.', 403);
    }
    const now = new Date(nowMs).toISOString();
    record.status = 'approved';
    record.approvedAt = now;
    record.approvedByCsuid = owner.csuid;
    record.updatedAt = now;
    return structuredClone(record);
  }

  listF17TeachingGuides(
    sessionToken: string,
    opts?: { nowMs?: number }
  ): F17TeachingGuideRecord[] {
    const owner = this.verifyOwner(sessionToken, {
      requireActiveEntitlement: false,
      allowExpiredReadOnly: true,
      nowMs: opts?.nowMs
    });
    return Array.from(this.f17TeachingGuides.values())
      .filter(g => g.ownerCsuid === owner.csuid && g.workspaceId === owner.workspace.workspaceId)
      .map(g => structuredClone(g));
  }

  // ---------------------------------------------------------------------------
  // STAGE 5C: GENUINE PDF EXPORT & OWNER-EXCLUSIVE DOCUMENT STORAGE
  // ---------------------------------------------------------------------------

  private buildDocumentRenderInput(
    owner: VerifiedF0OwnerContext,
    input: {
      documentType: 'lesson_note' | 'f16_lecture_note' | 'f17_teaching_guide';
      sourceEntityId: string;
    }
  ): {
    renderInput: MultilingualDocumentInput;
    title: string;
    subject: string;
    classGrade: string;
    topic: string;
    sourceVersion: number;
    provenance: 'independent_personal' | 'school_instance';
    languageCode: string;
    writingDirection: WritingDirection;
  } {
    if (input.documentType === 'lesson_note') {
      const note = this.personalLessonNotes.get(input.sourceEntityId);
      if (!note || note.ownerCsuid !== owner.csuid) {
        throw new F0TeacherAccessError('F0_OWNER_MISMATCH_DENIED', 'Access denied.', 403);
      }
      const languageCode = note.languageCode || centralLanguageRegistry.inferSubjectLanguage(note.subject);
      const writingDirection = note.writingDirection || centralLanguageRegistry.getWritingDirection(languageCode);
      return {
        title: note.title,
        subject: note.subject,
        classGrade: note.classGrade,
        topic: note.topic,
        sourceVersion: note.currentVersion,
        provenance: note.provenance,
        languageCode,
        writingDirection,
        renderInput: {
          bannerLabel: "Curriculum Server Teacher's Suite — Personal Lesson Note",
          title: note.title,
          subtitle: `${note.subject} | ${note.classGrade} | Topic: ${note.topic}`,
          languageCode,
          writingDirection,
          metadataRows: [
            ['Author CSUID', owner.csuid],
            ['Provenance', note.provenance],
            ['Status / Version', `${note.status.toUpperCase()} (v${note.currentVersion})`]
          ],
          blocks: [
            { heading: 'Learning Objectives', lines: note.learningObjectives.map((o, i) => `${i + 1}. ${o}`) },
            { heading: 'Lesson Content', lines: note.contentMarkdown.split(/\r?\n/).filter(Boolean) }
          ],
          citations: []
        }
      };
    }

    if (input.documentType === 'f16_lecture_note') {
      const note = this.f16LectureNotes.get(input.sourceEntityId);
      if (!note || note.ownerCsuid !== owner.csuid) {
        throw new F0TeacherAccessError('F0_OWNER_MISMATCH_DENIED', 'Access denied.', 403);
      }
      const languageCode = note.languageCode || centralLanguageRegistry.inferSubjectLanguage(note.subject);
      const writingDirection = note.writingDirection || centralLanguageRegistry.getWritingDirection(languageCode);
      return {
        title: note.title,
        subject: note.subject,
        classGrade: note.classGrade,
        topic: note.topic,
        sourceVersion: note.currentVersion,
        provenance: note.provenance,
        languageCode,
        writingDirection,
        renderInput: {
          bannerLabel: "Curriculum Server Teacher's Suite — F16 Lecture Notes",
          title: note.title,
          subtitle: `${note.educationAuthority} | ${note.subject} | ${note.classGrade} | ${note.topic}`,
          languageCode,
          writingDirection,
          metadataRows: [
            ['Owner', `${owner.fullName} (${owner.csuid})`],
            ['Curriculum', `${note.curriculum} (${note.academicLevel})`],
            ['Status / Version', `${note.status.toUpperCase()} (v${note.currentVersion})`]
          ],
          blocks: [
            { heading: 'Overview', lines: [note.sections.overview] },
            {
              heading: 'Learning Objectives',
              lines: note.sections.learningObjectives.map((o, i) => `${i + 1}. ${o}`)
            },
            {
              heading: 'Key Concepts & Worked Examples',
              lines: note.sections.keyConceptsAndExplanations.flatMap(c => [
                `• ${c.heading}: ${c.explanation}`,
                ...c.workedExamples.map(ex => `   - ${ex}`)
              ])
            },
            {
              heading: 'Classroom Activities & Guided Exercises',
              lines: [
                ...note.sections.classroomActivities.map(a => `• Activity: ${a}`),
                ...note.sections.guidedExercises.map((e, i) => `• Exercise ${i + 1}: ${e.prompt} (Hint: ${e.solutionHint})`)
              ]
            },
            {
              heading: 'Assessment Questions',
              lines: note.sections.assessmentQuestions.map(
                (q, i) => `${i + 1}. [${q.bloomLevel}] ${q.question} — Expected: ${q.expectedAnswer}`
              )
            },
            {
              heading: 'Summary Takeaways',
              lines: note.sections.summaryTakeaways.map(t => `• ${t}`)
            }
          ],
          citations: note.citations
        }
      };
    }

    const guide = this.f17TeachingGuides.get(input.sourceEntityId);
    if (!guide || guide.ownerCsuid !== owner.csuid) {
      throw new F0TeacherAccessError('F0_OWNER_MISMATCH_DENIED', 'Access denied.', 403);
    }
    const languageCode = guide.languageCode || centralLanguageRegistry.inferSubjectLanguage(guide.subject);
    const writingDirection = guide.writingDirection || centralLanguageRegistry.getWritingDirection(languageCode);
    return {
      title: guide.title,
      subject: guide.subject,
      classGrade: guide.classGrade,
      topic: guide.topic,
      sourceVersion: guide.currentVersion,
      provenance: guide.provenance,
      languageCode,
      writingDirection,
      renderInput: {
        bannerLabel: "Curriculum Server Teacher's Suite — F17 Classroom Teaching Guide",
        title: guide.title,
        subtitle: `${guide.subject} | ${guide.classGrade} | ${guide.topic} | ${guide.durationMinutes} Minutes`,
        languageCode,
        writingDirection,
        metadataRows: [
          ['Owner', `${owner.fullName} (${owner.csuid})`],
          ['Duration', `${guide.durationMinutes} minutes`],
          ['Status / Version', `${guide.status.toUpperCase()} (v${guide.currentVersion})`]
        ],
        blocks: [
          { heading: 'Lesson Introduction', lines: [guide.sections.lessonIntroduction] },
          {
            heading: 'Learning Objectives & Prior Knowledge Check',
            lines: [
              ...guide.sections.learningObjectives.map((o, i) => `${i + 1}. ${o}`),
              ...guide.sections.priorKnowledgeCheck.map(p => `• Prior Check: ${p}`)
            ]
          },
          {
            heading: 'Timed Teaching Sequence',
            lines: guide.sections.teachingSequence.map(
              s =>
                `[${s.durationMinutes}m] ${s.stage} (${s.instructionalMethod}): ${s.teacherExplanation} | Students: ${s.studentParticipation}`
            )
          },
          {
            heading: 'Differentiation & Common Misconceptions',
            lines: [
              ...guide.sections.differentiatedInstruction.supportForStrugglingLearners.map(s => `• Support: ${s}`),
              ...guide.sections.differentiatedInstruction.extensionForAdvancedLearners.map(s => `• Extension: ${s}`),
              ...guide.sections.commonMisconceptionsAndCorrections.map(
                m => `• Misconception: ${m.misconception} -> Correction: ${m.correctiveGuidance}`
              )
            ]
          },
          {
            heading: 'Conclusion, Homework & Outcome Evaluation',
            lines: [
              guide.sections.lessonConclusion,
              ...guide.sections.homeworkAssignment.map(h => `• Homework: ${h}`),
              ...guide.sections.learningOutcomeEvaluation.map(e => `• Evaluation: ${e}`)
            ]
          }
        ],
        citations: guide.citations
      }
    };
  }

  exportDocumentFormatted(
    sessionToken: string,
    input: {
      documentType: 'lesson_note' | 'f16_lecture_note' | 'f17_teaching_guide';
      sourceEntityId: string;
      format?: 'pdf' | 'html' | 'markdown';
      nowMs?: number;
    }
  ): { document: TeacherSuiteDocumentRecord; buffer: Buffer } {
    const nowMs = input.nowMs ?? Date.now();
    const owner = this.verifyOwner(sessionToken, {
      requireActiveEntitlement: false,
      allowExpiredReadOnly: true,
      nowMs
    });

    const format = input.format || 'pdf';
    const built = this.buildDocumentRenderInput(owner, input);
    const buffer =
      format === 'html'
        ? Buffer.from(renderMultilingualHtml(built.renderInput), 'utf8')
        : format === 'markdown'
          ? Buffer.from(renderMultilingualMarkdown(built.renderInput), 'utf8')
          : renderEducationalPdf(built.renderInput);

    const mimeType: TeacherSuiteDocumentRecord['mimeType'] =
      format === 'html' ? 'text/html' : format === 'markdown' ? 'text/markdown' : 'application/pdf';
    const ext = format === 'html' ? 'html' : format === 'markdown' ? 'md' : 'pdf';

    const checksumSha256 = createHash('sha256').update(buffer).digest('hex');
    const documentId = `doc_${randomUUID()}`;
    const record: TeacherSuiteDocumentRecord = {
      documentId,
      ownerCsuid: owner.csuid,
      workspaceId: owner.workspace.workspaceId,
      provenance: built.provenance,
      documentType: input.documentType,
      sourceEntityId: input.sourceEntityId,
      sourceVersion: built.sourceVersion,
      title: built.title,
      subject: built.subject,
      classGrade: built.classGrade,
      topic: built.topic,
      languageCode: built.languageCode,
      writingDirection: built.writingDirection,
      mimeType,
      storageObjectKey: `teachers-suite/${owner.workspace.workspaceId}/${input.documentType}/${documentId}.${ext}`,
      checksumSha256,
      byteLength: buffer.byteLength,
      createdAt: new Date(nowMs).toISOString()
    };

    this.documents.set(documentId, { record, buffer });
    this.recordContentAudit({
      eventType: 'document_exported',
      actorCsuid: owner.csuid,
      targetWorkspaceId: owner.workspace.workspaceId,
      targetTenantId: null,
      outcome: 'allowed',
      reasonCode: `DOCUMENT_EXPORTED_${format.toUpperCase()}`,
      details: `Exported ${input.documentType} '${input.sourceEntityId}' as ${format.toUpperCase()} (${built.languageCode}/${built.writingDirection}).`
    });
    return { document: { ...record }, buffer };
  }

  exportDocumentPdf(
    sessionToken: string,
    input: {
      documentType: 'lesson_note' | 'f16_lecture_note' | 'f17_teaching_guide';
      sourceEntityId: string;
      nowMs?: number;
    }
  ): { document: TeacherSuiteDocumentRecord; pdfBuffer: Buffer } {
    const { document, buffer } = this.exportDocumentFormatted(sessionToken, {
      ...input,
      format: 'pdf'
    });
    return { document, pdfBuffer: buffer };
  }

  listMyDocuments(
    sessionToken: string,
    opts?: { nowMs?: number }
  ): TeacherSuiteDocumentRecord[] {
    const owner = this.verifyOwner(sessionToken, {
      requireActiveEntitlement: false,
      allowExpiredReadOnly: true,
      nowMs: opts?.nowMs
    });
    return Array.from(this.documents.values())
      .filter(d => d.record.ownerCsuid === owner.csuid && d.record.workspaceId === owner.workspace.workspaceId)
      .map(d => ({ ...d.record }));
  }

  /**
   * Direct document retrieval — enforces strict F0 ownership check on every download/read.
   * Blocks Test 8 (another authenticated teacher guessing or pasting a direct document URL/ID).
   */
  downloadDocument(
    sessionToken: string,
    documentId: string,
    opts?: { nowMs?: number }
  ): { document: TeacherSuiteDocumentRecord; buffer: Buffer } {
    const owner = this.verifyOwner(sessionToken, {
      requireActiveEntitlement: false,
      allowExpiredReadOnly: true,
      nowMs: opts?.nowMs
    });
    const stored = this.documents.get(documentId);
    if (!stored || stored.record.ownerCsuid !== owner.csuid) {
      this.recordContentAudit({
        eventType: 'f0_cross_owner_attempt_blocked',
        actorCsuid: owner.csuid,
        targetWorkspaceId: owner.workspace.workspaceId,
        targetTenantId: null,
        outcome: 'denied',
        reasonCode: 'DIRECT_DOCUMENT_OWNER_MISMATCH',
        details: `Blocked direct document retrieval attempt for '${documentId}'.`
      });
      throw new F0TeacherAccessError('F0_OWNER_MISMATCH_DENIED', 'Access denied.', 403);
    }
    return { document: { ...stored.record }, buffer: Buffer.from(stored.buffer) };
  }

  // ---------------------------------------------------------------------------
  // STAGE 6: F18 STUDENT LECTURE NOTES PUBLICATION & CURRICULUM FLOW BRIDGE
  // ---------------------------------------------------------------------------

  private readonly f18WithdrawalListeners = new Set<(pub: F18StudentPublicationRecord) => void>();
  private runtimeWhatsAppDispatchPort?: F18WhatsAppDispatchPort;

  setWhatsAppDispatchPort(port: F18WhatsAppDispatchPort | undefined): void {
    this.runtimeWhatsAppDispatchPort = port;
  }

  onPublicationWithdrawn(listener: (pub: F18StudentPublicationRecord) => void): () => void {
    this.f18WithdrawalListeners.add(listener);
    return () => {
      this.f18WithdrawalListeners.delete(listener);
    };
  }

  publishF16ToF18(
    sessionToken: string,
    input: {
      lectureNoteId: string;
      tenantId: string;
      schoolId: string;
      applicationInstanceId: string;
      academicSession: string;
      term: string;
      classGrade?: string;
      classId?: string | null;
      subjectId?: string | null;
      authorizedRecipientScope?: 'class' | 'subject' | 'selected_students';
      authorizedStudentIds?: string[];
      expiresAt?: string | null;
      schoolAuthorizationReference: string;
      nowMs?: number;
    }
  ): F18StudentPublicationRecord {
    const nowMs = input.nowMs ?? Date.now();
    const owner = this.verifyOwner(sessionToken, { requireActiveEntitlement: true, nowMs });

    const lectureNote = this.f16LectureNotes.get(input.lectureNoteId);
    if (!lectureNote || lectureNote.ownerCsuid !== owner.csuid) {
      throw new F0TeacherAccessError('F0_OWNER_MISMATCH_DENIED', 'Access denied.', 403);
    }
    if (!lectureNote.publishableToF18 || lectureNote.status !== 'approved') {
      throw new TeachersSuiteContentError(
        'F18_REQUIRES_APPROVED_F16',
        'F16 lecture note must be explicitly reviewed and approved by the teacher before publishing to F18 Student Lecture Notes.',
        400
      );
    }

    const activeAffiliation = owner.schoolAffiliations.find(
      a =>
        a.status === 'active' &&
        a.tenantId === input.tenantId &&
        a.schoolId === input.schoolId &&
        a.applicationInstanceId === input.applicationInstanceId
    );
    if (!activeAffiliation) {
      throw new F0TeacherAccessError(
        'F0_OWNER_MISMATCH_DENIED',
        'Teacher does not hold an active school affiliation authorized to publish to the target school instance.',
        403
      );
    }
    if (!input.schoolAuthorizationReference || input.schoolAuthorizationReference.trim().length < 4) {
      throw new TeachersSuiteContentError(
        'F18_AUTHORIZATION_REQUIRED',
        'A valid schoolAuthorizationReference is required to publish F18 Student Lecture Notes into Curriculum Flow.',
        400
      );
    }

    // Supersede any existing published version for the same lecture note + school + class + academic session
    const targetClass = input.classGrade?.trim() || lectureNote.classGrade;
    let nextPublicationVersion = 1;
    for (const existing of this.f18Publications.values()) {
      if (
        existing.lectureNoteId === lectureNote.id &&
        existing.tenantId === input.tenantId &&
        existing.schoolId === input.schoolId &&
        existing.classGrade === targetClass &&
        existing.academicSession === input.academicSession
      ) {
        nextPublicationVersion = Math.max(nextPublicationVersion, existing.publicationVersion + 1);
        if (existing.status === 'published') {
          existing.status = 'superseded';
        }
      }
    }

    // Create a clean student-facing PDF snapshot for this F18 publication
    const { document } = this.exportDocumentPdf(sessionToken, {
      documentType: 'f16_lecture_note',
      sourceEntityId: lectureNote.id,
      nowMs
    });

    const publication: F18StudentPublicationRecord = {
      publicationId: `f18pub_${randomUUID()}`,
      lectureNoteId: lectureNote.id,
      lectureNoteVersion: lectureNote.currentVersion,
      publicationVersion: nextPublicationVersion,
      sourceContentType: 'f16_lecture_note',
      ownerCsuid: owner.csuid,
      sourceProvenance: lectureNote.provenance,
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      applicationInstanceId: input.applicationInstanceId,
      academicSession: input.academicSession.trim(),
      term: input.term.trim(),
      classGrade: targetClass,
      classId: input.classId ?? null,
      subject: lectureNote.subject,
      subjectId: input.subjectId ?? null,
      topic: lectureNote.topic,
      title: lectureNote.title,
      approvedSnapshot: structuredClone(lectureNote.sections),
      citations: structuredClone(lectureNote.citations),
      schoolAuthorizationReference: input.schoolAuthorizationReference.trim(),
      authorizedRecipientScope: input.authorizedRecipientScope ?? 'class',
      ...(input.authorizedStudentIds ? { authorizedStudentIds: [...new Set(input.authorizedStudentIds)] } : {}),
      expiresAt: input.expiresAt ?? null,
      status: 'published',
      publishedAt: new Date(nowMs).toISOString(),
      publishedByCsuid: owner.csuid,
      withdrawnAt: null,
      withdrawnReason: null,
      documentId: document.documentId
    };

    this.f18Publications.set(publication.publicationId, publication);
    this.recordContentAudit({
      eventType: 'f18_published',
      actorCsuid: owner.csuid,
      targetWorkspaceId: owner.workspace.workspaceId,
      targetTenantId: input.tenantId,
      outcome: 'allowed',
      reasonCode: 'F18_PUBLISHED_TO_CURRICULUM_FLOW',
      details: `Published F16 '${lectureNote.id}' v${lectureNote.currentVersion} as F18 '${publication.publicationId}' (pub v${publication.publicationVersion}) for ${input.schoolId} / ${targetClass}.`
    });
    return structuredClone(publication);
  }

  publishLessonNoteToF18(
    sessionToken: string,
    input: {
      lessonNoteId: string;
      tenantId: string;
      schoolId: string;
      applicationInstanceId: string;
      academicSession: string;
      term: string;
      classGrade?: string;
      authorizedRecipientScope?: 'class' | 'subject' | 'selected_students';
      authorizedStudentIds?: string[];
      expiresAt?: string | null;
      schoolAuthorizationReference: string;
      nowMs?: number;
    }
  ): F18StudentPublicationRecord {
    const nowMs = input.nowMs ?? Date.now();
    const owner = this.verifyOwner(sessionToken, { requireActiveEntitlement: true, nowMs });
    const note = this.personalLessonNotes.get(input.lessonNoteId);
    if (!note || note.ownerCsuid !== owner.csuid) {
      throw new F0TeacherAccessError('F0_OWNER_MISMATCH_DENIED', 'Access denied.', 403);
    }
    if (note.status !== 'approved') {
      throw new TeachersSuiteContentError(
        'F18_REQUIRES_APPROVED_LESSON_NOTE',
        'Lesson note must be explicitly approved by the teacher before publishing to F18.',
        400
      );
    }
    const activeAffiliation = owner.schoolAffiliations.find(
      a =>
        a.status === 'active' &&
        a.tenantId === input.tenantId &&
        a.schoolId === input.schoolId &&
        a.applicationInstanceId === input.applicationInstanceId
    );
    if (!activeAffiliation) {
      throw new F0TeacherAccessError(
        'F0_OWNER_MISMATCH_DENIED',
        'Teacher does not hold an active school affiliation authorized to publish to the target school instance.',
        403
      );
    }
    if (!input.schoolAuthorizationReference || input.schoolAuthorizationReference.trim().length < 4) {
      throw new TeachersSuiteContentError(
        'F18_AUTHORIZATION_REQUIRED',
        'A valid schoolAuthorizationReference is required.',
        400
      );
    }
    const targetClass = input.classGrade?.trim() || note.classGrade;
    const { document } = this.exportDocumentPdf(sessionToken, {
      documentType: 'lesson_note',
      sourceEntityId: note.id,
      nowMs
    });
    const publication: F18StudentPublicationRecord = {
      publicationId: `f18pub_${randomUUID()}`,
      lectureNoteId: note.id,
      lectureNoteVersion: note.currentVersion,
      publicationVersion: 1,
      sourceContentType: 'lesson_note',
      ownerCsuid: owner.csuid,
      sourceProvenance: note.provenance,
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      applicationInstanceId: input.applicationInstanceId,
      academicSession: input.academicSession.trim(),
      term: input.term.trim(),
      classGrade: targetClass,
      subject: note.subject,
      topic: note.topic,
      title: note.title,
      approvedSnapshot: {
        overview: note.contentMarkdown.slice(0, 600),
        curriculumRequirements: [`${note.subject} — ${targetClass} (${note.topic})`],
        learningObjectives: [...note.learningObjectives],
        keyConceptsAndExplanations: [
          {
            heading: note.topic,
            explanation: note.contentMarkdown,
            workedExamples: []
          }
        ],
        classroomActivities: [],
        guidedExercises: [],
        assessmentQuestions: [],
        summaryTakeaways: note.learningObjectives.slice(0, 3)
      },
      citations: [],
      schoolAuthorizationReference: input.schoolAuthorizationReference.trim(),
      authorizedRecipientScope: input.authorizedRecipientScope ?? 'class',
      ...(input.authorizedStudentIds ? { authorizedStudentIds: [...new Set(input.authorizedStudentIds)] } : {}),
      expiresAt: input.expiresAt ?? null,
      status: 'published',
      publishedAt: new Date(nowMs).toISOString(),
      publishedByCsuid: owner.csuid,
      withdrawnAt: null,
      withdrawnReason: null,
      documentId: document.documentId
    };
    this.f18Publications.set(publication.publicationId, publication);
    this.recordContentAudit({
      eventType: 'f18_published',
      actorCsuid: owner.csuid,
      targetWorkspaceId: owner.workspace.workspaceId,
      targetTenantId: input.tenantId,
      outcome: 'allowed',
      reasonCode: 'F18_LESSON_NOTE_PUBLISHED',
      details: `Published approved Lesson Note '${note.id}' as F18 '${publication.publicationId}' for ${input.schoolId} / ${targetClass}.`
    });
    return structuredClone(publication);
  }

  /**
   * Layer A — Independent F18 Educational Publication Authorization Validator.
   * Called by CMAG Educational Content Distribution before enqueueing and immediately
   * prior to dispatch for scheduled or retried deliveries.
   */
  validateF18PublicationForEcd(input: {
    publicationId: string;
    publicationVersion?: number;
    tenantId: string;
    schoolId?: string;
    teacherCsuid?: string;
    nowMs?: number;
  }): {
    authorized: boolean;
    reasonCode: string;
    reasonMessage?: string;
    publication?: F18StudentPublicationRecord;
  } {
    const nowMs = input.nowMs ?? Date.now();
    const pub = this.f18Publications.get(input.publicationId);
    if (!pub) {
      return { authorized: false, reasonCode: 'F18_PUBLICATION_NOT_FOUND', reasonMessage: 'Educational publication not found.' };
    }
    if (pub.tenantId !== input.tenantId) {
      return { authorized: false, reasonCode: 'F18_CROSS_TENANT_DENIED', reasonMessage: 'Publication does not belong to target tenant.' };
    }
    if (input.schoolId && pub.schoolId !== input.schoolId) {
      return { authorized: false, reasonCode: 'F18_SCHOOL_MISMATCH_DENIED', reasonMessage: 'Publication does not belong to target school.' };
    }
    if (pub.status !== 'published') {
      return {
        authorized: false,
        reasonCode: pub.status === 'withdrawn' ? 'F18_PUBLICATION_WITHDRAWN' : 'F18_PUBLICATION_INACTIVE',
        reasonMessage: pub.withdrawnReason || `Publication status is '${pub.status}'.`
      };
    }
    if (pub.expiresAt && new Date(pub.expiresAt).getTime() <= nowMs) {
      return { authorized: false, reasonCode: 'F18_PUBLICATION_EXPIRED', reasonMessage: 'Publication authorization has expired.' };
    }
    if (input.publicationVersion !== undefined && pub.publicationVersion !== input.publicationVersion) {
      return {
        authorized: false,
        reasonCode: 'F18_PUBLICATION_VERSION_MISMATCH',
        reasonMessage: `Requested publication version v${input.publicationVersion} does not match approved v${pub.publicationVersion}.`
      };
    }
    if (input.teacherCsuid && pub.ownerCsuid !== input.teacherCsuid) {
      return {
        authorized: false,
        reasonCode: 'F18_TEACHER_NOT_AUTHORIZED',
        reasonMessage: 'Teacher does not own or hold delegated authority for this publication.'
      };
    }
    return {
      authorized: true,
      reasonCode: 'F18_LAYER_A_AUTHORIZED',
      publication: structuredClone(pub)
    };
  }

  /**
   * Layer A — Checks whether an individual student falls within the approved F18 publication scope.
   */
  isStudentEligibleUnderF18(
    publicationId: string,
    student: {
      studentId: string;
      tenantId: string;
      schoolId: string;
      classGrade: string;
      enrolledSubjects?: string[];
      academicSession?: string;
      isActive?: boolean;
    },
    nowMs = Date.now()
  ): { eligible: boolean; reasonCode: string; reasonMessage?: string } {
    const pubCheck = this.validateF18PublicationForEcd({
      publicationId,
      tenantId: student.tenantId,
      schoolId: student.schoolId,
      nowMs
    });
    if (!pubCheck.authorized || !pubCheck.publication) {
      return { eligible: false, reasonCode: pubCheck.reasonCode, reasonMessage: pubCheck.reasonMessage };
    }
    const pub = pubCheck.publication;
    if (student.isActive === false) {
      return { eligible: false, reasonCode: 'STUDENT_INACTIVE_OR_TRANSFERRED', reasonMessage: 'Student is no longer active in this school.' };
    }
    if (student.academicSession && student.academicSession.trim().toLowerCase() !== pub.academicSession.trim().toLowerCase()) {
      return { eligible: false, reasonCode: 'ACADEMIC_SESSION_MISMATCH', reasonMessage: 'Student is not enrolled in this academic session.' };
    }
    if (pub.authorizedRecipientScope === 'selected_students' && Array.isArray(pub.authorizedStudentIds) && pub.authorizedStudentIds.length > 0) {
      if (!pub.authorizedStudentIds.includes(student.studentId)) {
        return { eligible: false, reasonCode: 'STUDENT_NOT_IN_F18_AUTHORIZED_LIST', reasonMessage: 'Student is outside the publication authorized recipient list.' };
      }
      return { eligible: true, reasonCode: 'F18_STUDENT_ELIGIBLE' };
    }
    if (pub.authorizedRecipientScope === 'subject' && Array.isArray(student.enrolledSubjects)) {
      const normalizedSubjects = student.enrolledSubjects.map(s => s.trim().toLowerCase());
      if (!normalizedSubjects.includes(pub.subject.trim().toLowerCase())) {
        return { eligible: false, reasonCode: 'STUDENT_NOT_ENROLLED_IN_SUBJECT', reasonMessage: `Student is not enrolled in ${pub.subject}.` };
      }
      return { eligible: true, reasonCode: 'F18_STUDENT_ELIGIBLE' };
    }
    if (student.classGrade.trim().toLowerCase() !== pub.classGrade.trim().toLowerCase()) {
      return { eligible: false, reasonCode: 'STUDENT_CLASS_MISMATCH', reasonMessage: `Student class (${student.classGrade}) does not match publication class (${pub.classGrade}).` };
    }
    return { eligible: true, reasonCode: 'F18_STUDENT_ELIGIBLE' };
  }

  /**
   * Retrieves the exact approved PDF snapshot bytes for an active F18 publication.
   * Never exposes private teacher workspace storage keys.
   */
  getApprovedF18PdfArtifact(
    publicationId: string,
    publicationVersion?: number,
    nowMs = Date.now()
  ): { filename: string; mimeType: 'application/pdf'; checksumSha256: string; byteLength: number; buffer: Buffer } | null {
    const pub = this.f18Publications.get(publicationId);
    if (!pub || pub.status !== 'published') return null;
    if (pub.expiresAt && new Date(pub.expiresAt).getTime() <= nowMs) return null;
    if (publicationVersion !== undefined && pub.publicationVersion !== publicationVersion) return null;
    const stored = this.documents.get(pub.documentId);
    if (!stored) return null;
    const safeSlug = pub.title.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64) || 'lesson_note';
    return {
      filename: `${safeSlug}_v${pub.publicationVersion}.pdf`,
      mimeType: 'application/pdf',
      checksumSha256: stored.record.checksumSha256,
      byteLength: stored.record.byteLength,
      buffer: Buffer.from(stored.buffer)
    };
  }

  getF18PublicationById(publicationId: string): F18StudentPublicationRecord | null {
    const pub = this.f18Publications.get(publicationId);
    return pub ? structuredClone(pub) : null;
  }

  withdrawF18Publication(
    sessionToken: string,
    publicationId: string,
    reason: string,
    nowMs = Date.now()
  ): F18StudentPublicationRecord {
    const owner = this.verifyOwner(sessionToken, { requireActiveEntitlement: true, nowMs });
    const pub = this.f18Publications.get(publicationId);
    if (!pub || pub.ownerCsuid !== owner.csuid) {
      throw new F0TeacherAccessError('F0_OWNER_MISMATCH_DENIED', 'Access denied.', 403);
    }
    pub.status = 'withdrawn';
    pub.withdrawnAt = new Date(nowMs).toISOString();
    pub.withdrawnReason = reason.trim() || 'Withdrawn by author teacher';

    this.recordContentAudit({
      eventType: 'f18_withdrawn',
      actorCsuid: owner.csuid,
      targetWorkspaceId: owner.workspace.workspaceId,
      targetTenantId: pub.tenantId,
      outcome: 'allowed',
      reasonCode: 'F18_WITHDRAWN',
      details: `Withdrew F18 publication '${publicationId}': ${pub.withdrawnReason}`
    });

    const snapshot = structuredClone(pub);
    for (const listener of this.f18WithdrawalListeners) {
      try {
        listener(snapshot);
      } catch {
        // Listener isolation
      }
    }
    return snapshot;
  }

  listTeacherF18Publications(sessionToken: string, opts?: { nowMs?: number }): F18StudentPublicationRecord[] {
    const owner = this.verifyOwner(sessionToken, {
      requireActiveEntitlement: false,
      allowExpiredReadOnly: true,
      nowMs: opts?.nowMs
    });
    return Array.from(this.f18Publications.values())
      .filter(p => p.ownerCsuid === owner.csuid)
      .map(p => structuredClone(p));
  }

  /**
   * Optional WhatsApp distribution via existing CMAG messaging channel.
   * WhatsApp acts strictly as a distribution channel — never exposes private storage URLs or teacher workspace paths.
   */
  async distributeF18ViaWhatsApp(
    sessionToken: string,
    input: {
      publicationId: string;
      recipients: Array<{ studentId: string; displayName: string; phoneE164: string }>;
      nowMs?: number;
    }
  ): Promise<F18WhatsAppDistributionRecord> {
    const nowMs = input.nowMs ?? Date.now();
    const owner = this.verifyOwner(sessionToken, { requireActiveEntitlement: true, nowMs });
    const pub = this.f18Publications.get(input.publicationId);
    if (!pub || pub.ownerCsuid !== owner.csuid) {
      throw new F0TeacherAccessError('F0_OWNER_MISMATCH_DENIED', 'Access denied.', 403);
    }
    if (pub.status !== 'published') {
      throw new TeachersSuiteContentError(
        'F18_NOT_PUBLISHED',
        'Only currently published F18 Student Lecture Notes can be distributed via WhatsApp.',
        400
      );
    }
    const validRecipients = (input.recipients || []).filter(
      r => r.studentId.trim() && /^\+[1-9]\d{7,14}$/.test(r.phoneE164.trim())
    );
    if (validRecipients.length === 0) {
      throw new TeachersSuiteContentError(
        'F18_INVALID_RECIPIENTS',
        'At least one verified student recipient with a valid E.164 WhatsApp number is required.',
        400
      );
    }

    const portalAccessSummary = `New approved ${pub.subject} Lecture Notes ("${pub.title}") are available in your Curriculum Flow Student Library for ${pub.classGrade} (${pub.academicSession}, ${pub.term}). Sign in to Curriculum Flow to read or download.`;

    const dispatchPort = this.runtimeWhatsAppDispatchPort ?? this.whatsAppDispatchPort;
    if (!dispatchPort) {
      throw new TeachersSuiteContentError(
        'F18_CMAG_ECD_NOT_CONFIGURED',
        'CMAG WhatsApp Educational Content Distribution gateway is not wired in this runtime. Direct simulated delivery is prohibited.',
        503
      );
    }

    const dispatchResult = await dispatchPort.dispatchPublicationNotice({
      tenantId: pub.tenantId,
      schoolId: pub.schoolId,
      classGrade: pub.classGrade,
      publicationId: pub.publicationId,
      title: pub.title,
      subject: pub.subject,
      topic: pub.topic,
      recipients: validRecipients,
      portalAccessSummary
    });
    const status: F18WhatsAppDistributionRecord['status'] = dispatchResult.status;
    const cmagMessageIds: string[] = dispatchResult.cmagMessageIds;

    const record: F18WhatsAppDistributionRecord = {
      distributionId: `f18wa_${randomUUID()}`,
      publicationId: pub.publicationId,
      tenantId: pub.tenantId,
      schoolId: pub.schoolId,
      classGrade: pub.classGrade,
      recipientCount: validRecipients.length,
      dispatchedByCsuid: owner.csuid,
      channel: 'whatsapp_cmag',
      status,
      cmagMessageIds,
      signedAccessSummary: portalAccessSummary,
      createdAt: new Date(nowMs).toISOString()
    };

    const existing = this.f18WhatsAppDistributions.get(pub.publicationId) || [];
    existing.push(record);
    this.f18WhatsAppDistributions.set(pub.publicationId, existing);

    this.recordContentAudit({
      eventType: 'f18_whatsapp_distributed',
      actorCsuid: owner.csuid,
      targetWorkspaceId: owner.workspace.workspaceId,
      targetTenantId: pub.tenantId,
      outcome: 'allowed',
      reasonCode: 'F18_WHATSAPP_CMAG_DISPATCHED',
      details: `Dispatched F18 '${pub.publicationId}' notification via CMAG WhatsApp channel to ${validRecipients.length} verified class recipient(s).`
    });
    return { ...record };
  }

  // ---------------------------------------------------------------------------
  // CURRICULUM FLOW STUDENT CONSUMPTION (STRICT CLASS / SCHOOL / SESSION ISOLATION)
  // ---------------------------------------------------------------------------

  listStudentLibraryF18(student: StudentF18RequestContext): F18StudentPublicationRecord[] {
    const tenantId = student.tenantId.trim();
    const schoolId = student.schoolId.trim();
    const classGrade = student.classGrade.trim().toLowerCase();
    const academicSession = student.academicSession.trim().toLowerCase();

    return Array.from(this.f18Publications.values())
      .filter(
        p =>
          p.status === 'published' &&
          p.tenantId === tenantId &&
          p.schoolId === schoolId &&
          p.classGrade.trim().toLowerCase() === classGrade &&
          p.academicSession.trim().toLowerCase() === academicSession
      )
      .map(p => structuredClone(p));
  }

  getStudentPublicationF18(
    student: StudentF18RequestContext,
    publicationId: string
  ): F18StudentPublicationRecord {
    const pub = this.f18Publications.get(publicationId);
    const matchesScope =
      pub &&
      pub.status === 'published' &&
      pub.tenantId === student.tenantId.trim() &&
      pub.schoolId === student.schoolId.trim() &&
      pub.classGrade.trim().toLowerCase() === student.classGrade.trim().toLowerCase() &&
      pub.academicSession.trim().toLowerCase() === student.academicSession.trim().toLowerCase();

    if (!matchesScope || !pub) {
      this.f18StudentAccessAudits.push({
        auditId: `f18aud_${randomUUID()}`,
        timestamp: new Date().toISOString(),
        studentId: student.studentId,
        tenantId: student.tenantId,
        schoolId: student.schoolId,
        classGrade: student.classGrade,
        academicSession: student.academicSession,
        publicationId,
        outcome: 'denied',
        reasonCode: !pub
          ? 'PUBLICATION_NOT_FOUND'
          : pub.status !== 'published'
            ? 'PUBLICATION_NOT_PUBLISHED'
            : 'STUDENT_SCOPE_MISMATCH'
      });
      this.recordContentAudit({
        eventType: 'f18_student_access_denied',
        actorCsuid: null,
        targetWorkspaceId: null,
        targetTenantId: student.tenantId,
        outcome: 'denied',
        reasonCode: 'F18_STUDENT_SCOPE_DENIED',
        details: `Denied student '${student.studentId}' (${student.schoolId}/${student.classGrade}) access to F18 '${publicationId}'.`
      });
      throw new TeachersSuiteContentError(
        'F18_STUDENT_ACCESS_DENIED',
        'Requested student lecture note is not available for your school, class, or academic session.',
        403
      );
    }

    this.f18StudentAccessAudits.push({
      auditId: `f18aud_${randomUUID()}`,
      timestamp: new Date().toISOString(),
      studentId: student.studentId,
      tenantId: student.tenantId,
      schoolId: student.schoolId,
      classGrade: student.classGrade,
      academicSession: student.academicSession,
      publicationId: pub.publicationId,
      outcome: 'allowed',
      reasonCode: 'F18_STUDENT_AUTHORIZED_READ'
    });
    this.recordContentAudit({
      eventType: 'f18_student_accessed',
      actorCsuid: null,
      targetWorkspaceId: null,
      targetTenantId: student.tenantId,
      outcome: 'allowed',
      reasonCode: 'F18_STUDENT_READ',
      details: `Student '${student.studentId}' accessed published F18 '${pub.publicationId}'.`
    });
    return structuredClone(pub);
  }

  listStudentAccessAudit(filter?: { tenantId?: string; publicationId?: string }): F18StudentAccessAuditEntry[] {
    return this.f18StudentAccessAudits
      .filter(
        a =>
          (!filter?.tenantId || a.tenantId === filter.tenantId) &&
          (!filter?.publicationId || a.publicationId === filter.publicationId)
      )
      .map(a => ({ ...a }));
  }

  listAllSecurityAuditEvents(filter?: { actorCsuid?: string; targetWorkspaceId?: string }): TeacherSuiteSecurityAuditEvent[] {
    const f0Events = this.f0Identity.listAuditEvents(filter);
    const contentEvents = this.contentAuditEvents.filter(
      e =>
        (!filter?.actorCsuid || e.actorCsuid === filter.actorCsuid) &&
        (!filter?.targetWorkspaceId || e.targetWorkspaceId === filter.targetWorkspaceId)
    );
    return [...f0Events, ...contentEvents].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  }
}
