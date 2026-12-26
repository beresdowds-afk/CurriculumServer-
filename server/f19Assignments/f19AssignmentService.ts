/**
 * F19 — Curriculum-Aware Assignment & Homework Management System (AHMS) Core Domain Service.
 *
 * Architectural & Security Invariants:
 *  - School-owned & strictly tenant-isolated (tenantId + schoolId + applicationInstanceId).
 *  - Control Plane entitlement enforced on every single operation; Teacher's Suite / F0 prohibited.
 *  - Teacher authorization scope (assigned classGrade + subject) enforced for authoring/publishing/grading.
 *  - Vertex AI integration routed through Central AI Gateway prompt orchestrator + strict response validator.
 *  - Answer keys and marking schemes are NEVER projected into student or parent responses.
 *  - Primary-school minor parent notifications enforced strictly server-side using all 6 eligibility criteria;
 *    secondary-school students receive assignments directly and are excluded from parent F19 notifications.
 *  - CMag WhatsApp delivery uses deterministic idempotency keys and fault isolation (portal availability
 *    never fails if WhatsApp delivery fails).
 *  - AI-assisted subjective grading drafts NEVER commit or release without explicit teacher approval.
 */

import crypto from 'crypto';
import {
  type F19AnalyticsSummary,
  type F19AssignmentRecord,
  type F19AssignmentStatus,
  type F19AssignmentType,
  type F19AssessmentRecord,
  type F19AuditLogRecord,
  type F19CurriculumReferenceRecord,
  type F19DeliveryOutboxRecord,
  type F19DifficultyLevel,
  type F19GuardianLinkRecord,
  type F19InstructionalCoverageStatus,
  type F19MarkingSchemeRecord,
  type F19ParentAssignmentView,
  type F19PedagogicalMode,
  type F19PublicationRecord,
  type F19QuestionRecord,
  type F19QuestionType,
  type F19RecipientRecord,
  type F19SchoolLevel,
  type F19StudentEnrollmentRecord,
  type F19StudentSafeAssignment,
  type F19StudentSafeQuestion,
  type F19SubmissionAttachmentRecord,
  type F19SubmissionFormat,
  type F19SubmissionRecord
} from '../../packages/shared-types/src/f19Assignments';
import { assertSafePromptPayload, buildOrchestratedPrompt } from '../ai/promptOrchestrator';
import { validateAiResponse } from '../ai/responseValidator';
import { CurriculumIntelligenceResolver } from '../teachersSuite/curriculumIntelligenceResolver';
import type { CmagEventHooks } from '../messaging/eventHooks';
import {
  F19ControlPlaneProvisioningService,
  F19ProvisioningError
} from './f19ProvisioningService';

export type F19DomainErrorCode =
  | 'F19_VALIDATION_ERROR'
  | 'F19_NOT_FOUND'
  | 'F19_CROSS_TENANT_ACCESS_DENIED'
  | 'F19_UNAUTHORIZED_TEACHER'
  | 'F19_UNAUTHORIZED_STUDENT'
  | 'F19_UNAUTHORIZED_GUARDIAN'
  | 'F19_SECONDARY_PARENT_NOTIFICATION_PROHIBITED'
  | 'F19_UNTAUGHT_RETROSPECTIVE_REJECTED'
  | 'F19_INVALID_STATE_TRANSITION'
  | 'F19_FILE_UPLOAD_REJECTED'
  | 'F19_TEACHER_APPROVAL_REQUIRED'
  | 'F19_AI_DISABLED'
  | 'F19_NO_ELIGIBLE_RECIPIENTS';

export class F19DomainError extends Error {
  constructor(
    public readonly code: F19DomainErrorCode,
    message: string,
    public readonly httpStatus = 400
  ) {
    super(message);
    this.name = 'F19DomainError';
  }
}

export interface F19ActorContext {
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  actorId: string;
  actorName: string;
  actorRole: 'teacher' | 'student' | 'parent' | 'school_admin' | 'platform_admin';
  sourceApplication?: string | null;
  subscriptionType?: string | null;
}

export interface F19TeacherScopeRecord {
  teacherId: string;
  tenantId: string;
  schoolId: string;
  teacherName: string;
  assignedClasses: string[];
  assignedSubjects: string[];
  active: boolean;
}

export interface F19CmagDispatchRequest {
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  idempotencyKey: string;
  recipientKind: 'student' | 'primary_parent_guardian';
  recipientId: string;
  studentId: string;
  toPhoneE164: string;
  templateKey: string;
  messageBody: string;
  securePortalLink: string;
  actorId: string;
}

export interface F19CmagDispatchPort {
  dispatchWhatsApp(request: F19CmagDispatchRequest): Promise<{
    delivered: boolean;
    cmagMessageId?: string;
    errorMessage?: string;
  }>;
}

export interface F19VertexAiPort {
  generateJson(input: {
    taskType: 'f19_assignment_generation' | 'f19_subjective_grading_assist';
    systemInstruction: string;
    contents: string;
    payload: Record<string, unknown>;
  }): Promise<{ rawJson: string; requestId: string }>;
}

const DEFAULT_ALLOWED_EXTENSIONS = ['.pdf', '.png', '.jpg', '.jpeg', '.doc', '.docx', '.txt'] as const;

const PERMANENTLY_BLOCKED_EXTENSIONS = new Set([
  '.exe',
  '.sh',
  '.bat',
  '.cmd',
  '.com',
  '.msi',
  '.ps1',
  '.vbs',
  '.js',
  '.mjs',
  '.cjs',
  '.php',
  '.py',
  '.rb',
  '.jar',
  '.dll',
  '.so',
  '.html',
  '.htm',
  '.svg'
]);

const ALLOWED_MIME_TYPES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain'
]);

const VALID_ASSIGNMENT_TYPES = new Set<F19AssignmentType>([
  'class_assignment',
  'daily_homework',
  'weekly_homework',
  'topic_exercise',
  'revision_assignment',
  'take_home_assignment',
  'research_assignment',
  'practical_assignment',
  'reading_comprehension',
  'project_assignment',
  'holiday_assignment'
]);

const VALID_QUESTION_TYPES = new Set<F19QuestionType>([
  'mcq',
  'short_answer',
  'essay',
  'fill_in_the_gap',
  'math_calculation',
  'problem_solving',
  'matching',
  'diagram_exercise',
  'practical_exercise',
  'research_project'
]);

export function inferSchoolLevelFromClassGrade(classGrade: string): F19SchoolLevel {
  const normalized = classGrade.trim().toLowerCase();
  if (/primary|pry|basic\s*[1-6]|grade\s*[1-6]/.test(normalized)) return 'primary';
  if (/jss|junior\s+secondary|basic\s*[7-9]/.test(normalized)) return 'junior_secondary';
  return 'senior_secondary';
}

function normalizeGrade(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, ' ');
}

function isClassGradeMatch(assignedClass: string, targetClass: string): boolean {
  const a = normalizeGrade(assignedClass);
  const b = normalizeGrade(targetClass);
  return a === b || a.startsWith(b) || b.startsWith(a);
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function sanitizeFilename(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
}

function extractExtension(fileName: string): string {
  const idx = fileName.lastIndexOf('.');
  if (idx < 0) return '';
  return fileName.slice(idx).toLowerCase();
}

/**
 * Default fault-isolated adapter forwarding F19 WhatsApp notifications into CMagEventHooks.
 */
export function createF19CmagEventHooksAdapter(eventHooks?: CmagEventHooks | null): F19CmagDispatchPort {
  return {
    async dispatchWhatsApp(request) {
      if (eventHooks) {
        const res = await eventHooks.emitTenantWorkflowNotification({
          tenantId: request.tenantId,
          applicationId: 'app_curriculum_flow',
          applicationInstanceId: request.applicationInstanceId,
          category: 'academics',
          purpose: 'f19_assignment_distribution',
          recipientType: request.recipientKind === 'primary_parent_guardian' ? 'guardian' : 'student',
          recipientId: request.recipientId,
          studentId: request.studentId,
          guardianId: request.recipientKind === 'primary_parent_guardian' ? request.recipientId : undefined,
          toPhone: request.toPhoneE164,
          channel: 'whatsapp',
          templateKey: request.templateKey,
          message: request.messageBody,
          classification: 'transactional',
          idempotencyKey: request.idempotencyKey,
          actorSubject: request.actorId
        });
        if (!res.queued) {
          return { delivered: false, errorMessage: 'CMag gateway did not accept message for queueing.' };
        }
        return {
          delivered: true,
          cmagMessageId: res.outboxId || `cmag_${crypto.randomUUID().slice(0, 12)}`
        };
      }
      // Deterministic local CMag delivery simulation when DB-backed CMag hooks are not attached
      return {
        delivered: true,
        cmagMessageId: `cmag_wa_${crypto.randomUUID().slice(0, 12)}`
      };
    }
  };
}

/**
 * Default curriculum-grounded Vertex AI synthesis adapter (used in local dev/testing when live
 * Vertex AI credentials are not attached; always validates output via Central AI Gateway validator).
 */
export function createDefaultF19VertexAiPort(): F19VertexAiPort {
  return {
    async generateJson({ taskType, payload }) {
      const requestId = `vertex_f19_${crypto.randomUUID().slice(0, 12)}`;
      if (taskType === 'f19_subjective_grading_assist') {
        const maxMarks = Math.max(1, Number(payload.maxSubjectiveMarks || 10));
        const studentText = String(payload.studentResponse || '').trim();
        const wordCount = studentText ? studentText.split(/\s+/).length : 0;
        const ratio = Math.min(0.9, Math.max(0.35, wordCount / 40));
        const suggestedScore = Math.round(maxMarks * ratio * 10) / 10;
        return {
          requestId,
          rawJson: JSON.stringify({
            suggestedScore,
            feedback:
              wordCount >= 15
                ? 'Draft AI evaluation: Student demonstrates relevant conceptual understanding aligned with the marking rubric; teacher verification required before finalizing.'
                : 'Draft AI evaluation: Response is brief and misses supporting steps required by the marking rubric; teacher review recommended.',
            corrections: [
              'Show intermediate working and explicitly reference the core curriculum principle.',
              'Verify final units or definitions against classroom notes.'
            ],
            requiresTeacherApproval: true
          })
        };
      }

      const subject = String(payload.subject || 'Mathematics');
      const classGrade = String(payload.classGrade || 'JSS 2A');
      const topic = String(payload.topic || 'Core Curriculum Topic');
      const mode = String(payload.pedagogicalMode || 'retrospective_assessment') as F19PedagogicalMode;
      const assignmentType = String(payload.assignmentType || 'daily_homework');
      const requestedTypes = Array.isArray(payload.questionTypes) && payload.questionTypes.length > 0
        ? (payload.questionTypes as F19QuestionType[])
        : (['mcq', 'short_answer', 'problem_solving'] as F19QuestionType[]);
      const questionCount = Math.max(1, Math.min(15, Number(payload.questionCount || 4)));
      const totalMarks = Math.max(questionCount, Number(payload.totalMarks || 20));
      const objectives = Array.isArray(payload.learningObjectives) && payload.learningObjectives.length > 0
        ? (payload.learningObjectives as string[])
        : [
            `Demonstrate mastery of ${topic} in ${subject} (${classGrade}).`,
            `Apply ${topic} principles accurately to structured exercises.`
          ];
      const remediationGaps = String(payload.remediationGaps || '');

      const baseMark = Math.floor(totalMarks / questionCount);
      let remainder = totalMarks - baseMark * questionCount;

      const questions = Array.from({ length: questionCount }, (_, idx) => {
        const qType = requestedTypes[idx % requestedTypes.length];
        const marks = baseMark + (remainder > 0 ? 1 : 0);
        if (remainder > 0) remainder -= 1;
        const obj = objectives[idx % objectives.length];
        const isAuto = qType === 'mcq' || qType === 'fill_in_the_gap';

        if (qType === 'mcq') {
          return {
            questionType: 'mcq',
            prompt:
              mode === 'prospective_preparation'
                ? `[Preparatory Check ${idx + 1}] Before our upcoming lesson on ${topic}, which statement best introduces the foundational idea of ${topic}?`
                : `Which of the following correctly applies the core principle of ${topic} in ${subject}?`,
            marks,
            difficulty: String(payload.difficulty || 'standard'),
            learningObjective: obj,
            options: [
              { optionId: `opt_${idx}_a`, label: 'A', text: `Accurate application of ${topic} following NERDC guidelines` },
              { optionId: `opt_${idx}_b`, label: 'B', text: `Unrelated assumption outside ${topic}` },
              { optionId: `opt_${idx}_c`, label: 'C', text: `Incomplete partial rule ignoring key variables` },
              { optionId: `opt_${idx}_d`, label: 'D', text: `Inverted relationship contradicting ${topic}` }
            ],
            suggestedAnswer: 'A',
            markingRubric: `Award full ${marks} marks for selecting option A.`,
            objectiveAutoGradable: true
          };
        }

        if (qType === 'fill_in_the_gap') {
          return {
            questionType: 'fill_in_the_gap',
            prompt: `Complete the statement accurately: The primary rule governing ${topic} requires __________ to maintain consistency.`,
            marks,
            difficulty: String(payload.difficulty || 'standard'),
            learningObjective: obj,
            suggestedAnswer: topic,
            markingRubric: `Award full ${marks} marks for exact conceptual term or equivalent phrasing.`,
            objectiveAutoGradable: true
          };
        }

        return {
          questionType: qType,
          prompt:
            mode === 'reinforcement_remediation'
              ? `[Remediation Practice ${idx + 1}] Address the identified gap (${remediationGaps || topic}): explain step by step how to solve a ${topic} exercise for ${classGrade}.`
              : mode === 'prospective_preparation'
                ? `[Preparatory Inquiry ${idx + 1}] Read your introductory note on ${topic} and outline two real-life examples you expect to explore in the next class.`
                : `Work through a structured ${qType.replace(/_/g, ' ')} problem on ${topic} (${subject}, ${classGrade}), showing all reasoning steps clearly.`,
          marks,
          difficulty: String(payload.difficulty || 'standard'),
          learningObjective: obj,
          suggestedAnswer: `Complete step-by-step ${subject} model solution addressing ${obj} with clear reasoning and verified conclusion.`,
          markingRubric: `Award 40% for accurate concept identification, 40% for logical method/steps, and 20% for verified conclusion (${marks} marks total).`,
          objectiveAutoGradable: isAuto
        };
      });

      const modeTitlePrefix =
        mode === 'prospective_preparation'
          ? 'Preparatory Pre-Lesson Activity'
          : mode === 'reinforcement_remediation'
            ? 'Targeted Remediation & Practice'
            : 'Curriculum Assessment';

      const instructions =
        mode === 'prospective_preparation'
          ? `[PREPARATORY LEARNING ACTIVITY — NOT YET TAUGHT] Complete these orientation and guided reading prompts on ${topic} to prepare for our upcoming ${subject} class.`
          : mode === 'reinforcement_remediation'
            ? `[REINFORCEMENT & REMEDIATION] Focus carefully on the target misconceptions (${remediationGaps || topic}). Show every step clearly so your teacher can confirm mastery.`
            : `Answer all questions based on the taught ${subject} lessons covering ${topic}. Submit neatly via the Student Assignment Centre before the deadline.`;

      return {
        requestId,
        rawJson: JSON.stringify({
          title: `${modeTitlePrefix}: ${topic} (${assignmentType.replace(/_/g, ' ')})`,
          instructions,
          learningObjectives: objectives,
          questions,
          markingScheme: {
            totalMarks,
            passMark: Math.ceil(totalMarks * 0.5),
            gradingNotes:
              'Objective items are eligible for automatic scoring against the teacher-approved answer key. Subjective responses require explicit teacher review and approval before final grade release.',
            criteria: [
              { criterion: 'Conceptual Accuracy', maxMarks: Math.ceil(totalMarks * 0.4), guidance: 'Aligned with official NERDC standards.' },
              { criterion: 'Method & Problem Solving', maxMarks: Math.floor(totalMarks * 0.4), guidance: 'Logical steps and clear working.' },
              { criterion: 'Presentation & Clarity', maxMarks: totalMarks - Math.ceil(totalMarks * 0.4) - Math.floor(totalMarks * 0.4), guidance: 'Legible explanations and proper notation.' }
            ]
          }
        })
      };
    }
  };
}

export interface CreateManualAssignmentInput {
  academicSession?: string;
  academicTerm?: string;
  classGrade: string;
  subject: string;
  topic: string;
  subtopic?: string | null;
  assignmentType: F19AssignmentType;
  pedagogicalMode: F19PedagogicalMode;
  instructionalCoverage: F19InstructionalCoverageStatus;
  instructionalContextSummary?: string;
  remediationTargetGaps?: string[];
  title: string;
  instructions: string;
  learningObjectives?: string[];
  difficulty?: F19DifficultyLevel;
  expectedDurationMinutes?: number;
  submissionFormat?: F19SubmissionFormat;
  allowedFileExtensions?: string[];
  maxFileSizeBytes?: number;
  submissionDeadline: string;
  questions: Array<{
    questionType: F19QuestionType;
    prompt: string;
    marks: number;
    difficulty?: F19DifficultyLevel;
    learningObjective?: string;
    options?: Array<{ label: string; text: string }>;
    matchingPairs?: Array<{ left: string; right: string }>;
    diagramPrompt?: string | null;
    suggestedAnswer: string;
    markingRubric: string;
    objectiveAutoGradable?: boolean;
  }>;
  markingScheme?: Partial<F19MarkingSchemeRecord>;
  extraCurriculumReferences?: Array<Omit<F19CurriculumReferenceRecord, 'referenceId'>>;
}

export interface GenerateVertexAiAssignmentInput {
  academicSession?: string;
  academicTerm?: string;
  classGrade: string;
  subject: string;
  topic: string;
  subtopic?: string | null;
  assignmentType: F19AssignmentType;
  pedagogicalMode: F19PedagogicalMode;
  instructionalCoverage: F19InstructionalCoverageStatus;
  instructionalContextSummary?: string;
  remediationTargetGaps?: string[];
  difficulty?: F19DifficultyLevel;
  questionCount?: number;
  questionTypes?: F19QuestionType[];
  totalMarks?: number;
  expectedDurationMinutes?: number;
  submissionFormat?: F19SubmissionFormat;
  submissionDeadline: string;
  extraCurriculumReferences?: Array<Omit<F19CurriculumReferenceRecord, 'referenceId'>>;
}

export interface PublishAssignmentInput {
  targetingMode: 'entire_class' | 'selected_students' | 'student_group' | 'individual_student';
  selectedStudentIds?: string[];
  studentGroupId?: string;
  portalBaseUrl?: string;
  dispatchWhatsApp?: boolean;
}

export interface SubmitAssignmentInput {
  textResponse?: string;
  questionAnswers?: Array<{ questionId: string; answerText: string }>;
  attachments?: Array<{
    fileName: string;
    mimeType: string;
    byteLength: number;
    contentBase64?: string;
  }>;
}

export interface GradeSubmissionInput {
  subjectiveScore: number;
  teacherComments: string;
  corrections?: string[];
  resubmissionRequested?: boolean;
  resubmissionInstructions?: string | null;
  releaseImmediately?: boolean;
}

export class F19AssignmentService {
  private readonly curriculumResolver = new CurriculumIntelligenceResolver();
  private readonly teacherScopes = new Map<string, F19TeacherScopeRecord>();
  private readonly studentEnrollments = new Map<string, F19StudentEnrollmentRecord>();
  private readonly guardianLinks = new Map<string, F19GuardianLinkRecord>();
  private readonly assignments = new Map<string, F19AssignmentRecord>();
  private readonly publications = new Map<string, F19PublicationRecord>();
  private readonly recipients = new Map<string, F19RecipientRecord>();
  private readonly submissions = new Map<string, F19SubmissionRecord>();
  private readonly assessments = new Map<string, F19AssessmentRecord>();
  private readonly deliveryOutbox = new Map<string, F19DeliveryOutboxRecord>();
  private readonly outboxByIdempotency = new Map<string, string>();
  private readonly auditLogs: F19AuditLogRecord[] = [];

  constructor(
    public readonly provisioningService: F19ControlPlaneProvisioningService,
    private readonly cmagPort: F19CmagDispatchPort = createF19CmagEventHooksAdapter(null),
    private readonly vertexAiPort: F19VertexAiPort = createDefaultF19VertexAiPort()
  ) {}

  private logAudit(entry: Omit<F19AuditLogRecord, 'auditId' | 'timestamp'>): void {
    this.auditLogs.push({
      auditId: `f19_aud_${crypto.randomUUID().slice(0, 12)}`,
      timestamp: new Date().toISOString(),
      ...entry
    });
  }

  private assertEntitled(actor: F19ActorContext) {
    try {
      return this.provisioningService.assertSchoolEntitled({
        tenantId: actor.tenantId,
        schoolId: actor.schoolId,
        applicationInstanceId: actor.applicationInstanceId,
        sourceApplication: actor.sourceApplication,
        subscriptionType: actor.subscriptionType
      });
    } catch (err) {
      if (err instanceof F19ProvisioningError) {
        this.logAudit({
          tenantId: actor.tenantId,
          schoolId: actor.schoolId,
          actorId: actor.actorId,
          actorRole: actor.actorRole,
          action: 'entitlement_check',
          entityType: 'school_entitlement',
          entityId: actor.applicationInstanceId,
          outcome: 'denied',
          reasonCode: err.code,
          details: err.message
        });
      }
      throw err;
    }
  }

  // ---------------------------------------------------------------------------
  // School Enrolment, Teacher Scope & Guardian Registries (School-Owned)
  // ---------------------------------------------------------------------------

  registerTeacherScope(record: F19TeacherScopeRecord): F19TeacherScopeRecord {
    const key = `${record.tenantId}::${record.schoolId}::${record.teacherId}`;
    this.teacherScopes.set(key, {
      ...record,
      assignedClasses: [...record.assignedClasses],
      assignedSubjects: [...record.assignedSubjects]
    });
    return record;
  }

  registerStudentEnrollment(record: F19StudentEnrollmentRecord): F19StudentEnrollmentRecord {
    const key = `${record.tenantId}::${record.schoolId}::${record.studentId}`;
    this.studentEnrollments.set(key, {
      ...record,
      studentGroupIds: [...record.studentGroupIds]
    });
    return record;
  }

  registerGuardianLink(record: F19GuardianLinkRecord): F19GuardianLinkRecord {
    const key = `${record.tenantId}::${record.schoolId}::${record.guardianUserId}::${record.studentId}`;
    this.guardianLinks.set(key, { ...record });
    return record;
  }

  listSchoolStudents(actor: F19ActorContext): F19StudentEnrollmentRecord[] {
    this.assertEntitled(actor);
    return Array.from(this.studentEnrollments.values()).filter(
      s => s.tenantId === actor.tenantId && s.schoolId === actor.schoolId && s.activeEnrolment
    );
  }

  private assertAuthorizedTeacher(
    actor: F19ActorContext,
    classGrade: string,
    subject: string,
    action: string
  ): F19TeacherScopeRecord {
    if (actor.actorRole !== 'teacher') {
      this.logAudit({
        tenantId: actor.tenantId,
        schoolId: actor.schoolId,
        actorId: actor.actorId,
        actorRole: actor.actorRole,
        action,
        entityType: 'teacher_authorization',
        entityId: actor.actorId,
        outcome: 'denied',
        reasonCode: 'F19_UNAUTHORIZED_TEACHER',
        details: `Role '${actor.actorRole}' is not authorized to perform teacher action '${action}'.`
      });
      throw new F19DomainError(
        'F19_UNAUTHORIZED_TEACHER',
        `Only an authorized subject teacher may perform '${action}'.`,
        403
      );
    }

    const key = `${actor.tenantId}::${actor.schoolId}::${actor.actorId}`;
    const scope = this.teacherScopes.get(key);
    if (!scope || !scope.active) {
      this.logAudit({
        tenantId: actor.tenantId,
        schoolId: actor.schoolId,
        actorId: actor.actorId,
        actorRole: actor.actorRole,
        action,
        entityType: 'teacher_authorization',
        entityId: actor.actorId,
        outcome: 'denied',
        reasonCode: 'F19_UNAUTHORIZED_TEACHER',
        details: 'Teacher is not registered in this school instance.'
      });
      throw new F19DomainError(
        'F19_UNAUTHORIZED_TEACHER',
        'Teacher is not registered as active within this school instance.',
        403
      );
    }

    const hasClass = scope.assignedClasses.some(c => isClassGradeMatch(c, classGrade));
    const hasSubject = scope.assignedSubjects.some(
      s => s.trim().toLowerCase() === subject.trim().toLowerCase()
    );

    if (!hasClass || !hasSubject) {
      this.logAudit({
        tenantId: actor.tenantId,
        schoolId: actor.schoolId,
        actorId: actor.actorId,
        actorRole: actor.actorRole,
        action,
        entityType: 'teacher_authorization',
        entityId: `${classGrade}::${subject}`,
        outcome: 'denied',
        reasonCode: 'F19_UNAUTHORIZED_TEACHER',
        details: `Teacher '${actor.actorId}' is not assigned to ${subject} for ${classGrade}.`
      });
      throw new F19DomainError(
        'F19_UNAUTHORIZED_TEACHER',
        `Teacher is not authorized for ${subject} in ${classGrade}.`,
        403
      );
    }

    return scope;
  }

  private getAssignmentWithinTenant(actor: F19ActorContext, assignmentId: string): F19AssignmentRecord {
    const rec = this.assignments.get(assignmentId);
    if (!rec) {
      throw new F19DomainError('F19_NOT_FOUND', `Assignment '${assignmentId}' was not found.`, 404);
    }
    if (rec.tenantId !== actor.tenantId || rec.schoolId !== actor.schoolId) {
      this.logAudit({
        tenantId: actor.tenantId,
        schoolId: actor.schoolId,
        actorId: actor.actorId,
        actorRole: actor.actorRole,
        action: 'cross_tenant_assignment_access',
        entityType: 'assignment',
        entityId: assignmentId,
        outcome: 'denied',
        reasonCode: 'F19_CROSS_TENANT_ACCESS_DENIED',
        details: `Attempted cross-school access to assignment owned by school '${rec.schoolId}'.`
      });
      throw new F19DomainError(
        'F19_CROSS_TENANT_ACCESS_DENIED',
        'Access denied: assignment belongs to a different school instance.',
        403
      );
    }
    return rec;
  }

  private validatePedagogicalRules(input: {
    pedagogicalMode: F19PedagogicalMode;
    instructionalCoverage: F19InstructionalCoverageStatus;
    remediationTargetGaps?: string[];
  }): { isPreparatoryActivity: boolean; remediationTargetGaps: string[] } {
    if (input.pedagogicalMode === 'retrospective_assessment') {
      if (input.instructionalCoverage === 'not_yet_taught') {
        throw new F19DomainError(
          'F19_UNTAUGHT_RETROSPECTIVE_REJECTED',
          'Retrospective assessments require explicit teacher confirmation that the topic is fully_taught or partially_taught. Untaught topics must use prospective_preparation mode.',
          400
        );
      }
      return { isPreparatoryActivity: false, remediationTargetGaps: [] };
    }

    if (input.pedagogicalMode === 'prospective_preparation') {
      return { isPreparatoryActivity: true, remediationTargetGaps: [] };
    }

    if (input.pedagogicalMode === 'reinforcement_remediation') {
      const gaps = (input.remediationTargetGaps || []).map(g => g.trim()).filter(Boolean);
      if (gaps.length === 0) {
        throw new F19DomainError(
          'F19_VALIDATION_ERROR',
          'Reinforcement & remediation assignments must specify at least one target learning gap or misconception.',
          400
        );
      }
      return { isPreparatoryActivity: false, remediationTargetGaps: gaps };
    }

    throw new F19DomainError('F19_VALIDATION_ERROR', `Unsupported pedagogical mode '${String(input.pedagogicalMode)}'.`, 400);
  }

  private buildCurriculumReferences(
    classGrade: string,
    subject: string,
    topic: string,
    subtopic?: string | null,
    extra?: Array<Omit<F19CurriculumReferenceRecord, 'referenceId'>>
  ): { references: F19CurriculumReferenceRecord[]; learningObjectives: string[] } {
    const grounded = this.curriculumResolver.resolveGroundedContext({
      filter: {
        country: 'Nigeria',
        educationAuthority: 'NERDC',
        curriculum: 'NERDC National Curriculum',
        classGrade,
        subject,
        topic,
        subtopic: subtopic || undefined
      }
    });

    const refs: F19CurriculumReferenceRecord[] = grounded.citations.map((c, idx) => ({
      referenceId: `f19_ref_${idx + 1}_${crypto.randomUUID().slice(0, 6)}`,
      sourceKind: c.sourceType === 'approved_textbook_section' ? 'approved_textbook' : 'nerdc_curriculum',
      sourceId: c.sourceId,
      title: c.title,
      authority: c.authority,
      referenceCode: c.referenceCode || null
    }));

    for (const ex of extra || []) {
      refs.push({
        referenceId: `f19_ref_${crypto.randomUUID().slice(0, 8)}`,
        sourceKind: ex.sourceKind,
        sourceId: ex.sourceId,
        title: ex.title,
        authority: ex.authority,
        referenceCode: ex.referenceCode || null
      });
    }

    return { references: refs, learningObjectives: grounded.learningObjectives };
  }

  /**
   * Primary-School Minor Parent Notification Gate (Strict Server-Side Enforcement).
   * Enforces all 6 criteria; secondary-school students are unconditionally excluded.
   */
  evaluatePrimaryParentEligibility(input: {
    tenantId: string;
    schoolId: string;
    studentId: string;
    guardianUserId?: string;
    requireWhatsAppConsent?: boolean;
  }): {
    eligible: boolean;
    reasonCode:
      | 'ELIGIBLE_PRIMARY_MINOR_GUARDIAN'
      | 'F19_SECONDARY_PARENT_NOTIFICATION_PROHIBITED'
      | 'F19_UNAUTHORIZED_GUARDIAN'
      | 'STUDENT_INACTIVE_OR_NOT_FOUND'
      | 'NOT_VERIFIED_MINOR'
      | 'WHATSAPP_CONSENT_MISSING';
    student?: F19StudentEnrollmentRecord;
    eligibleGuardians: F19GuardianLinkRecord[];
  } {
    const student = this.studentEnrollments.get(`${input.tenantId}::${input.schoolId}::${input.studentId}`);
    if (!student || !student.activeEnrolment) {
      return { eligible: false, reasonCode: 'STUDENT_INACTIVE_OR_NOT_FOUND', eligibleGuardians: [] };
    }

    // Rule 2: Primary school ONLY — secondary students ALWAYS prohibited from parent F19 notifications
    if (student.schoolLevel !== 'primary') {
      return {
        eligible: false,
        reasonCode: 'F19_SECONDARY_PARENT_NOTIFICATION_PROHIBITED',
        student,
        eligibleGuardians: []
      };
    }

    // Rule 3: Verified minor age / status
    if (!student.isVerifiedMinor || student.ageYears >= 13) {
      return {
        eligible: false,
        reasonCode: 'NOT_VERIFIED_MINOR',
        student,
        eligibleGuardians: []
      };
    }

    // Rules 4 & 5: Verified parent/guardian link + active guardian account + academic view permission
    const matchingGuardians = Array.from(this.guardianLinks.values()).filter(g => {
      if (g.tenantId !== input.tenantId || g.schoolId !== input.schoolId || g.studentId !== input.studentId) {
        return false;
      }
      if (input.guardianUserId && g.guardianUserId !== input.guardianUserId) {
        return false;
      }
      return g.relationshipVerified && g.accountActive && g.canViewAcademics;
    });

    if (matchingGuardians.length === 0) {
      return {
        eligible: false,
        reasonCode: 'F19_UNAUTHORIZED_GUARDIAN',
        student,
        eligibleGuardians: []
      };
    }

    if (input.requireWhatsAppConsent) {
      const consented = matchingGuardians.filter(g => Boolean(g.whatsappPhoneE164) && g.whatsappConsentGranted);
      if (consented.length === 0) {
        return {
          eligible: false,
          reasonCode: 'WHATSAPP_CONSENT_MISSING',
          student,
          eligibleGuardians: []
        };
      }
      return {
        eligible: true,
        reasonCode: 'ELIGIBLE_PRIMARY_MINOR_GUARDIAN',
        student,
        eligibleGuardians: consented
      };
    }

    return {
      eligible: true,
      reasonCode: 'ELIGIBLE_PRIMARY_MINOR_GUARDIAN',
      student,
      eligibleGuardians: matchingGuardians
    };
  }

  // ---------------------------------------------------------------------------
  // F19.1 Manual Assignment Authoring
  // ---------------------------------------------------------------------------

  createManualAssignment(actor: F19ActorContext, input: CreateManualAssignmentInput): F19AssignmentRecord {
    const entitlement = this.assertEntitled(actor);
    const teacher = this.assertAuthorizedTeacher(actor, input.classGrade, input.subject, 'create_manual_assignment');

    if (!VALID_ASSIGNMENT_TYPES.has(input.assignmentType)) {
      throw new F19DomainError('F19_VALIDATION_ERROR', `Invalid assignment type '${input.assignmentType}'.`, 400);
    }
    if (!input.title?.trim() || !input.instructions?.trim()) {
      throw new F19DomainError('F19_VALIDATION_ERROR', 'Assignment title and instructions are required.', 400);
    }
    if (!Array.isArray(input.questions) || input.questions.length === 0) {
      throw new F19DomainError('F19_VALIDATION_ERROR', 'At least one question is required.', 400);
    }

    const { isPreparatoryActivity, remediationTargetGaps } = this.validatePedagogicalRules({
      pedagogicalMode: input.pedagogicalMode,
      instructionalCoverage: input.instructionalCoverage,
      remediationTargetGaps: input.remediationTargetGaps
    });

    const { references, learningObjectives: defaultObjectives } = this.buildCurriculumReferences(
      input.classGrade,
      input.subject,
      input.topic,
      input.subtopic,
      input.extraCurriculumReferences
    );

    const questions: F19QuestionRecord[] = input.questions.map((q, idx) => {
      if (!VALID_QUESTION_TYPES.has(q.questionType)) {
        throw new F19DomainError('F19_VALIDATION_ERROR', `Invalid question type '${q.questionType}'.`, 400);
      }
      return {
        questionId: `f19_q_${crypto.randomUUID().slice(0, 10)}`,
        orderIndex: idx + 1,
        questionType: q.questionType,
        prompt: q.prompt.trim(),
        marks: Math.max(1, Number(q.marks || 1)),
        difficulty: q.difficulty || input.difficulty || 'standard',
        learningObjective: q.learningObjective?.trim() || defaultObjectives[0] || `Master ${input.topic}`,
        options: q.options?.map((o, oi) => ({
          optionId: `opt_${idx}_${oi}`,
          label: o.label.trim(),
          text: o.text.trim()
        })),
        matchingPairs: q.matchingPairs,
        diagramPrompt: q.diagramPrompt ?? null,
        suggestedAnswer: q.suggestedAnswer.trim(),
        markingRubric: q.markingRubric.trim(),
        objectiveAutoGradable: q.objectiveAutoGradable ?? (q.questionType === 'mcq' || q.questionType === 'fill_in_the_gap')
      };
    });

    const totalMarks = questions.reduce((sum, q) => sum + q.marks, 0);
    const sanitizedExtensions = (input.allowedFileExtensions && input.allowedFileExtensions.length > 0
      ? input.allowedFileExtensions
      : [...DEFAULT_ALLOWED_EXTENSIONS]
    )
      .map(e => (e.startsWith('.') ? e.toLowerCase() : `.${e.toLowerCase()}`))
      .filter(e => !PERMANENTLY_BLOCKED_EXTENSIONS.has(e));

    const finalInstructions =
      isPreparatoryActivity && !/preparatory/i.test(input.instructions)
        ? `[PREPARATORY LEARNING ACTIVITY] ${input.instructions.trim()}`
        : input.instructions.trim();

    const now = new Date().toISOString();
    const assignmentId = `f19_asg_${crypto.randomUUID().slice(0, 12)}`;
    const record: F19AssignmentRecord = {
      assignmentId,
      tenantId: actor.tenantId,
      schoolId: actor.schoolId,
      applicationInstanceId: actor.applicationInstanceId,
      teacherId: teacher.teacherId,
      teacherName: teacher.teacherName,
      academicSession: input.academicSession?.trim() || '2025/2026',
      academicTerm: input.academicTerm?.trim() || 'Third Term',
      classGrade: input.classGrade.trim(),
      schoolLevel: inferSchoolLevelFromClassGrade(input.classGrade),
      subject: input.subject.trim(),
      topic: input.topic.trim(),
      subtopic: input.subtopic?.trim() || null,
      assignmentType: input.assignmentType,
      pedagogicalMode: input.pedagogicalMode,
      instructionalCoverage: input.instructionalCoverage,
      instructionalContextSummary:
        input.instructionalContextSummary?.trim() ||
        `Teacher confirmed coverage: ${input.instructionalCoverage.replace(/_/g, ' ')}.`,
      isPreparatoryActivity,
      remediationTargetGaps,
      title: input.title.trim(),
      instructions: finalInstructions,
      learningObjectives:
        input.learningObjectives && input.learningObjectives.length > 0
          ? input.learningObjectives
          : defaultObjectives,
      difficulty: input.difficulty || 'standard',
      totalMarks,
      expectedDurationMinutes: Math.max(5, Number(input.expectedDurationMinutes || 30)),
      submissionFormat: input.submissionFormat || 'mixed_text_and_file',
      allowedFileExtensions: sanitizedExtensions.length > 0 ? sanitizedExtensions : [...DEFAULT_ALLOWED_EXTENSIONS],
      maxFileSizeBytes: Math.min(entitlement.maxAttachmentBytes, input.maxFileSizeBytes || entitlement.maxAttachmentBytes),
      issueDate: now,
      submissionDeadline: input.submissionDeadline,
      scheduledPublishAt: null,
      status: 'draft',
      generatedByVertexAi: false,
      aiGatewayRequestId: null,
      questions,
      markingScheme: {
        schemeId: `f19_ms_${crypto.randomUUID().slice(0, 10)}`,
        totalMarks,
        passMark: input.markingScheme?.passMark ?? Math.ceil(totalMarks * 0.5),
        gradingNotes:
          input.markingScheme?.gradingNotes ||
          'Teacher-authored marking scheme. Objective answers auto-checked; subjective marks require teacher sign-off.',
        criteria:
          input.markingScheme?.criteria && input.markingScheme.criteria.length > 0
            ? input.markingScheme.criteria
            : [{ criterion: 'Curriculum Mastery', maxMarks: totalMarks, guidance: 'Evaluate accuracy and completeness.' }]
      },
      curriculumReferences: references,
      currentVersion: 1,
      versions: [
        {
          versionNumber: 1,
          title: input.title.trim(),
          instructions: finalInstructions,
          totalMarks,
          questionCount: questions.length,
          changeSummary: 'Initial manual teacher draft created.',
          editedByTeacherId: teacher.teacherId,
          createdAt: now
        }
      ],
      approvedAt: null,
      approvedByTeacherId: null,
      publishedAt: null,
      withdrawnAt: null,
      withdrawnReason: null,
      cancelledAt: null,
      archivedAt: null,
      createdAt: now,
      updatedAt: now
    };

    this.assignments.set(assignmentId, record);
    this.logAudit({
      tenantId: actor.tenantId,
      schoolId: actor.schoolId,
      actorId: actor.actorId,
      actorRole: actor.actorRole,
      action: 'create_manual_assignment',
      entityType: 'assignment',
      entityId: assignmentId,
      outcome: 'allowed',
      reasonCode: 'CREATED',
      details: `Created manual ${record.assignmentType} (${record.pedagogicalMode}) for ${record.classGrade} ${record.subject}.`
    });
    return structuredClone(record);
  }

  // ---------------------------------------------------------------------------
  // F19.2 & F19.3 Vertex AI Curriculum-Aware Assignment Generation
  // ---------------------------------------------------------------------------

  async generateAssignmentWithVertexAi(
    actor: F19ActorContext,
    input: GenerateVertexAiAssignmentInput
  ): Promise<F19AssignmentRecord> {
    const entitlement = this.assertEntitled(actor);
    if (!entitlement.vertexAiEnabled) {
      throw new F19DomainError('F19_AI_DISABLED', 'Vertex AI assignment generation is disabled for this school instance.', 403);
    }

    const teacher = this.assertAuthorizedTeacher(actor, input.classGrade, input.subject, 'generate_vertex_ai_assignment');

    if (!VALID_ASSIGNMENT_TYPES.has(input.assignmentType)) {
      throw new F19DomainError('F19_VALIDATION_ERROR', `Invalid assignment type '${input.assignmentType}'.`, 400);
    }

    const { isPreparatoryActivity, remediationTargetGaps } = this.validatePedagogicalRules({
      pedagogicalMode: input.pedagogicalMode,
      instructionalCoverage: input.instructionalCoverage,
      remediationTargetGaps: input.remediationTargetGaps
    });

    const { references, learningObjectives } = this.buildCurriculumReferences(
      input.classGrade,
      input.subject,
      input.topic,
      input.subtopic,
      input.extraCurriculumReferences
    );

    const payload: Record<string, unknown> = {
      subject: input.subject,
      classGrade: input.classGrade,
      topic: input.topic,
      subtopic: input.subtopic || '',
      pedagogicalMode: input.pedagogicalMode,
      instructionalCoverage: input.instructionalCoverage,
      assignmentType: input.assignmentType,
      difficulty: input.difficulty || 'standard',
      questionCount: Math.max(1, Math.min(15, Number(input.questionCount || 4))),
      questionTypes: input.questionTypes || ['mcq', 'short_answer', 'problem_solving'],
      totalMarks: Math.max(5, Number(input.totalMarks || 20)),
      expectedDurationMinutes: Math.max(10, Number(input.expectedDurationMinutes || 30)),
      learningObjectives,
      remediationGaps: remediationTargetGaps.join('; '),
      referencesSummary: references.map(r => `[${r.sourceKind}] ${r.title} (${r.authority})`).join('\n')
    };

    assertSafePromptPayload(payload);
    const orchestrated = buildOrchestratedPrompt('f19_assignment_generation', payload, {
      tenantId: actor.tenantId,
      schoolName: actor.schoolId
    });

    const generated = await this.vertexAiPort.generateJson({
      taskType: 'f19_assignment_generation',
      systemInstruction: orchestrated.systemInstruction,
      contents: orchestrated.contents,
      payload
    });

    const validated = validateAiResponse('f19_assignment_generation', generated.rawJson) as {
      title: string;
      instructions: string;
      learningObjectives: string[];
      questions: Array<{
        questionType: F19QuestionType;
        prompt: string;
        marks: number;
        difficulty?: F19DifficultyLevel;
        learningObjective?: string;
        options?: Array<{ optionId?: string; label: string; text: string }>;
        suggestedAnswer: string;
        markingRubric: string;
        objectiveAutoGradable?: boolean;
      }>;
      markingScheme: {
        totalMarks: number;
        passMark: number;
        gradingNotes: string;
        criteria: Array<{ criterion: string; maxMarks: number; guidance: string }>;
      };
    };

    const questions: F19QuestionRecord[] = validated.questions.map((q, idx) => {
      const qType = VALID_QUESTION_TYPES.has(q.questionType) ? q.questionType : 'short_answer';
      return {
        questionId: `f19_q_${crypto.randomUUID().slice(0, 10)}`,
        orderIndex: idx + 1,
        questionType: qType,
        prompt: q.prompt.trim(),
        marks: Math.max(1, Number(q.marks || 1)),
        difficulty: q.difficulty || input.difficulty || 'standard',
        learningObjective: q.learningObjective?.trim() || learningObjectives[0] || `Master ${input.topic}`,
        options: q.options?.map((o, oi) => ({
          optionId: o.optionId || `opt_${idx}_${oi}`,
          label: o.label,
          text: o.text
        })),
        diagramPrompt: null,
        suggestedAnswer: q.suggestedAnswer.trim(),
        markingRubric: q.markingRubric.trim(),
        objectiveAutoGradable: q.objectiveAutoGradable ?? (qType === 'mcq' || qType === 'fill_in_the_gap')
      };
    });

    const computedTotalMarks = questions.reduce((sum, q) => sum + q.marks, 0);
    const instructions =
      isPreparatoryActivity && !/preparatory/i.test(validated.instructions)
        ? `[PREPARATORY LEARNING ACTIVITY] ${validated.instructions.trim()}`
        : validated.instructions.trim();

    const now = new Date().toISOString();
    const assignmentId = `f19_asg_${crypto.randomUUID().slice(0, 12)}`;
    const record: F19AssignmentRecord = {
      assignmentId,
      tenantId: actor.tenantId,
      schoolId: actor.schoolId,
      applicationInstanceId: actor.applicationInstanceId,
      teacherId: teacher.teacherId,
      teacherName: teacher.teacherName,
      academicSession: input.academicSession?.trim() || '2025/2026',
      academicTerm: input.academicTerm?.trim() || 'Third Term',
      classGrade: input.classGrade.trim(),
      schoolLevel: inferSchoolLevelFromClassGrade(input.classGrade),
      subject: input.subject.trim(),
      topic: input.topic.trim(),
      subtopic: input.subtopic?.trim() || null,
      assignmentType: input.assignmentType,
      pedagogicalMode: input.pedagogicalMode,
      instructionalCoverage: input.instructionalCoverage,
      instructionalContextSummary:
        input.instructionalContextSummary?.trim() ||
        `Vertex AI draft grounded in NERDC curriculum; teacher confirmed coverage: ${input.instructionalCoverage.replace(/_/g, ' ')}.`,
      isPreparatoryActivity,
      remediationTargetGaps,
      title: validated.title.trim(),
      instructions,
      learningObjectives: validated.learningObjectives.length > 0 ? validated.learningObjectives : learningObjectives,
      difficulty: input.difficulty || 'standard',
      totalMarks: computedTotalMarks,
      expectedDurationMinutes: Math.max(10, Number(input.expectedDurationMinutes || 30)),
      submissionFormat: input.submissionFormat || 'mixed_text_and_file',
      allowedFileExtensions: [...DEFAULT_ALLOWED_EXTENSIONS],
      maxFileSizeBytes: entitlement.maxAttachmentBytes,
      issueDate: now,
      submissionDeadline: input.submissionDeadline,
      scheduledPublishAt: null,
      status: 'draft', // Always editable draft awaiting teacher review & approval
      generatedByVertexAi: true,
      aiGatewayRequestId: generated.requestId,
      questions,
      markingScheme: {
        schemeId: `f19_ms_${crypto.randomUUID().slice(0, 10)}`,
        totalMarks: computedTotalMarks,
        passMark: Math.min(computedTotalMarks, validated.markingScheme.passMark || Math.ceil(computedTotalMarks * 0.5)),
        gradingNotes: validated.markingScheme.gradingNotes,
        criteria: validated.markingScheme.criteria
      },
      curriculumReferences: references,
      currentVersion: 1,
      versions: [
        {
          versionNumber: 1,
          title: validated.title.trim(),
          instructions,
          totalMarks: computedTotalMarks,
          questionCount: questions.length,
          changeSummary: `Initial Vertex AI curriculum-grounded draft (${generated.requestId}).`,
          editedByTeacherId: teacher.teacherId,
          createdAt: now
        }
      ],
      approvedAt: null,
      approvedByTeacherId: null,
      publishedAt: null,
      withdrawnAt: null,
      withdrawnReason: null,
      cancelledAt: null,
      archivedAt: null,
      createdAt: now,
      updatedAt: now
    };

    this.assignments.set(assignmentId, record);
    this.logAudit({
      tenantId: actor.tenantId,
      schoolId: actor.schoolId,
      actorId: actor.actorId,
      actorRole: actor.actorRole,
      action: 'generate_vertex_ai_assignment',
      entityType: 'assignment',
      entityId: assignmentId,
      outcome: 'allowed',
      reasonCode: 'GENERATED_DRAFT',
      details: `Vertex AI generated draft '${record.title}' (${record.pedagogicalMode}, req=${generated.requestId}).`
    });
    return structuredClone(record);
  }

  // ---------------------------------------------------------------------------
  // F19.4 Lifecycle, Versioning, Approval, Scheduling & Publication
  // ---------------------------------------------------------------------------

  listTeacherAssignments(actor: F19ActorContext): F19AssignmentRecord[] {
    this.assertEntitled(actor);
    return Array.from(this.assignments.values())
      .filter(a => a.tenantId === actor.tenantId && a.schoolId === actor.schoolId)
      .filter(a => (actor.actorRole === 'school_admin' ? true : a.teacherId === actor.actorId))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(a => structuredClone(a));
  }

  getTeacherAssignment(actor: F19ActorContext, assignmentId: string): F19AssignmentRecord {
    this.assertEntitled(actor);
    const rec = this.getAssignmentWithinTenant(actor, assignmentId);
    if (actor.actorRole === 'teacher') {
      this.assertAuthorizedTeacher(actor, rec.classGrade, rec.subject, 'view_teacher_assignment');
    } else if (actor.actorRole !== 'school_admin') {
      throw new F19DomainError('F19_UNAUTHORIZED_TEACHER', 'Teacher or school administrator access required.', 403);
    }
    return structuredClone(rec);
  }

  editAssignment(
    actor: F19ActorContext,
    assignmentId: string,
    updates: {
      title?: string;
      instructions?: string;
      submissionDeadline?: string;
      expectedDurationMinutes?: number;
      questions?: F19QuestionRecord[];
      changeSummary?: string;
    }
  ): F19AssignmentRecord {
    this.assertEntitled(actor);
    const rec = this.getAssignmentWithinTenant(actor, assignmentId);
    this.assertAuthorizedTeacher(actor, rec.classGrade, rec.subject, 'edit_assignment');

    if (rec.status === 'cancelled' || rec.status === 'archived') {
      throw new F19DomainError(
        'F19_INVALID_STATE_TRANSITION',
        `Cannot edit assignment in '${rec.status}' state.`,
        409
      );
    }

    const now = new Date().toISOString();
    if (updates.title?.trim()) rec.title = updates.title.trim();
    if (updates.instructions?.trim()) {
      rec.instructions =
        rec.isPreparatoryActivity && !/preparatory/i.test(updates.instructions)
          ? `[PREPARATORY LEARNING ACTIVITY] ${updates.instructions.trim()}`
          : updates.instructions.trim();
    }
    if (updates.submissionDeadline?.trim()) rec.submissionDeadline = updates.submissionDeadline.trim();
    if (typeof updates.expectedDurationMinutes === 'number' && updates.expectedDurationMinutes >= 5) {
      rec.expectedDurationMinutes = updates.expectedDurationMinutes;
    }
    if (Array.isArray(updates.questions) && updates.questions.length > 0) {
      rec.questions = updates.questions.map((q, idx) => ({ ...q, orderIndex: idx + 1 }));
      rec.totalMarks = rec.questions.reduce((sum, q) => sum + Math.max(1, q.marks), 0);
      rec.markingScheme.totalMarks = rec.totalMarks;
    }

    // Editing resets prior approval so teacher must re-approve before publication
    if (rec.status === 'approved' || rec.status === 'scheduled') {
      rec.status = 'draft';
      rec.approvedAt = null;
      rec.approvedByTeacherId = null;
      rec.scheduledPublishAt = null;
    }

    rec.currentVersion += 1;
    rec.updatedAt = now;
    rec.versions.push({
      versionNumber: rec.currentVersion,
      title: rec.title,
      instructions: rec.instructions,
      totalMarks: rec.totalMarks,
      questionCount: rec.questions.length,
      changeSummary: updates.changeSummary?.trim() || `Teacher updated assignment (v${rec.currentVersion}).`,
      editedByTeacherId: actor.actorId,
      createdAt: now
    });

    this.logAudit({
      tenantId: actor.tenantId,
      schoolId: actor.schoolId,
      actorId: actor.actorId,
      actorRole: actor.actorRole,
      action: 'edit_assignment',
      entityType: 'assignment',
      entityId: rec.assignmentId,
      outcome: 'allowed',
      reasonCode: 'VERSION_INCREMENTED',
      details: `Updated assignment to v${rec.currentVersion}.`
    });
    return structuredClone(rec);
  }

  approveAssignment(actor: F19ActorContext, assignmentId: string): F19AssignmentRecord {
    this.assertEntitled(actor);
    const rec = this.getAssignmentWithinTenant(actor, assignmentId);
    this.assertAuthorizedTeacher(actor, rec.classGrade, rec.subject, 'approve_assignment');

    if (rec.status !== 'draft' && rec.status !== 'withdrawn') {
      throw new F19DomainError(
        'F19_INVALID_STATE_TRANSITION',
        `Only 'draft' or 'withdrawn' assignments can be approved (current: '${rec.status}').`,
        409
      );
    }

    const now = new Date().toISOString();
    rec.status = 'approved';
    rec.approvedAt = now;
    rec.approvedByTeacherId = actor.actorId;
    rec.updatedAt = now;

    this.logAudit({
      tenantId: actor.tenantId,
      schoolId: actor.schoolId,
      actorId: actor.actorId,
      actorRole: actor.actorRole,
      action: 'approve_assignment',
      entityType: 'assignment',
      entityId: rec.assignmentId,
      outcome: 'allowed',
      reasonCode: 'APPROVED',
      details: `Teacher approved v${rec.currentVersion} for publication.`
    });
    return structuredClone(rec);
  }

  schedulePublication(actor: F19ActorContext, assignmentId: string, scheduledPublishAt: string): F19AssignmentRecord {
    this.assertEntitled(actor);
    const rec = this.getAssignmentWithinTenant(actor, assignmentId);
    this.assertAuthorizedTeacher(actor, rec.classGrade, rec.subject, 'schedule_assignment');

    if (rec.status !== 'approved') {
      throw new F19DomainError(
        'F19_INVALID_STATE_TRANSITION',
        'Assignment must be teacher-approved before scheduling publication.',
        409
      );
    }

    rec.status = 'scheduled';
    rec.scheduledPublishAt = scheduledPublishAt;
    rec.updatedAt = new Date().toISOString();
    return structuredClone(rec);
  }

  async publishAssignment(
    actor: F19ActorContext,
    assignmentId: string,
    input: PublishAssignmentInput
  ): Promise<{
    assignment: F19AssignmentRecord;
    publication: F19PublicationRecord;
    recipients: F19RecipientRecord[];
    outboxRecords: F19DeliveryOutboxRecord[];
  }> {
    const entitlement = this.assertEntitled(actor);
    const rec = this.getAssignmentWithinTenant(actor, assignmentId);
    this.assertAuthorizedTeacher(actor, rec.classGrade, rec.subject, 'publish_assignment');

    if (rec.status !== 'approved' && rec.status !== 'scheduled' && rec.status !== 'published') {
      throw new F19DomainError(
        'F19_INVALID_STATE_TRANSITION',
        'Assignment must be explicitly reviewed and approved by the teacher before publication.',
        409
      );
    }

    // F19.5 Authoritative Recipient Resolution from School Enrolment
    const enrolledInClass = Array.from(this.studentEnrollments.values()).filter(
      s =>
        s.tenantId === actor.tenantId &&
        s.schoolId === actor.schoolId &&
        s.activeEnrolment &&
        isClassGradeMatch(s.classGrade, rec.classGrade)
    );

    let targetStudents: F19StudentEnrollmentRecord[] = [];
    if (input.targetingMode === 'entire_class') {
      targetStudents = enrolledInClass;
    } else if (input.targetingMode === 'selected_students' || input.targetingMode === 'individual_student') {
      const requestedIds = new Set(input.selectedStudentIds || []);
      targetStudents = enrolledInClass.filter(s => requestedIds.has(s.studentId));
    } else if (input.targetingMode === 'student_group') {
      const groupId = String(input.studentGroupId || '').trim();
      targetStudents = enrolledInClass.filter(s => s.studentGroupIds.includes(groupId));
    }

    if (targetStudents.length === 0) {
      throw new F19DomainError(
        'F19_NO_ELIGIBLE_RECIPIENTS',
        `No active enrolled students matched targeting mode '${input.targetingMode}' for ${rec.classGrade}.`,
        400
      );
    }

    const now = new Date().toISOString();
    const publicationId = `f19_pub_${crypto.randomUUID().slice(0, 12)}`;
    rec.status = 'published';
    rec.publishedAt = now;
    rec.updatedAt = now;

    const createdRecipients: F19RecipientRecord[] = [];
    for (const student of targetStudents) {
      const recKey = `${rec.assignmentId}::${student.studentId}`;
      const existingRec = this.recipients.get(recKey);
      const recipientRecord: F19RecipientRecord = existingRec
        ? { ...existingRec, publicationId, portalAvailableAt: now }
        : {
            recipientRecordId: `f19_rcp_${crypto.randomUUID().slice(0, 10)}`,
            assignmentId: rec.assignmentId,
            publicationId,
            tenantId: actor.tenantId,
            schoolId: actor.schoolId,
            studentId: student.studentId,
            studentName: student.fullName,
            classGrade: student.classGrade,
            schoolLevel: student.schoolLevel,
            targetingMode: input.targetingMode,
            status: 'assigned',
            portalAvailableAt: now,
            submittedAt: null,
            gradedAt: null,
            releasedAt: null
          };
      this.recipients.set(recKey, recipientRecord);
      createdRecipients.push(recipientRecord);
    }

    // F19.8 Fault-Isolated CMag WhatsApp Distribution with Idempotency Keys
    const shouldDispatchWhatsApp = (input.dispatchWhatsApp ?? true) && entitlement.cmagWhatsappEnabled;
    const baseUrl = (input.portalBaseUrl || 'https://portal.curriculumflow.school').replace(/\/$/, '');
    const outboxRecords: F19DeliveryOutboxRecord[] = [];
    let queuedOrDelivered = 0;
    let failedCount = 0;

    if (shouldDispatchWhatsApp) {
      for (const student of targetStudents) {
        const portalLink = `${baseUrl}/student/assignments/${rec.assignmentId}`;
        const prepTag = rec.isPreparatoryActivity ? ' [Preparatory Activity]' : '';

        // 1. Direct Student WhatsApp Notification (when student has verified WhatsApp consent)
        if (student.whatsappPhoneE164 && student.whatsappConsentGranted) {
          const outbox = await this.dispatchWithIdempotency({
            actor,
            assignment: rec,
            publicationId,
            recipientKind: 'student',
            recipientId: student.studentId,
            studentId: student.studentId,
            destinationPhoneE164: student.whatsappPhoneE164,
            templateKey: 'f19_student_assignment_published',
            messageBody: `${rec.subject} Assignment${prepTag}: "${rec.title}" (${rec.classGrade}). Due: ${rec.submissionDeadline}. Open in Student Portal: ${portalLink}`,
            securePortalLink: portalLink
          });
          outboxRecords.push(outbox);
          if (outbox.status === 'delivered' || outbox.status === 'queued') queuedOrDelivered += 1;
          if (outbox.status === 'failed') failedCount += 1;
        }

        // 2. Primary-School Minor Parent Notification (STRICT SERVER-SIDE GATE)
        if (entitlement.primaryParentNotificationsEnabled) {
          const parentEligibility = this.evaluatePrimaryParentEligibility({
            tenantId: actor.tenantId,
            schoolId: actor.schoolId,
            studentId: student.studentId,
            requireWhatsAppConsent: true
          });

          if (parentEligibility.eligible) {
            for (const guardian of parentEligibility.eligibleGuardians) {
              const parentLink = `${baseUrl}/parent/wards/${student.studentId}/assignments/${rec.assignmentId}`;
              const outbox = await this.dispatchWithIdempotency({
                actor,
                assignment: rec,
                publicationId,
                recipientKind: 'primary_parent_guardian',
                recipientId: guardian.guardianUserId,
                studentId: student.studentId,
                destinationPhoneE164: guardian.whatsappPhoneE164!,
                templateKey: 'f19_primary_parent_assignment_notice',
                messageBody: `Primary School Assignment Notice for ${student.fullName} (${student.classGrade}) — ${rec.subject}: "${rec.title}"${prepTag}. Due: ${rec.submissionDeadline}. View in Parent Portal: ${parentLink}`,
                securePortalLink: parentLink
              });
              outboxRecords.push(outbox);
              if (outbox.status === 'delivered' || outbox.status === 'queued') queuedOrDelivered += 1;
              if (outbox.status === 'failed') failedCount += 1;
            }
          } else if (parentEligibility.reasonCode === 'F19_SECONDARY_PARENT_NOTIFICATION_PROHIBITED') {
            this.logAudit({
              tenantId: actor.tenantId,
              schoolId: actor.schoolId,
              actorId: actor.actorId,
              actorRole: actor.actorRole,
              action: 'parent_whatsapp_policy_gate',
              entityType: 'student',
              entityId: student.studentId,
              outcome: 'denied',
              reasonCode: 'F19_SECONDARY_PARENT_NOTIFICATION_PROHIBITED',
              details: `Excluded parent F19 WhatsApp notification for secondary-school student '${student.fullName}' (${student.classGrade}).`
            });
          }
        }
      }
    }

    const publication: F19PublicationRecord = {
      publicationId,
      assignmentId: rec.assignmentId,
      assignmentVersion: rec.currentVersion,
      tenantId: actor.tenantId,
      schoolId: actor.schoolId,
      applicationInstanceId: actor.applicationInstanceId,
      publishedByTeacherId: actor.actorId,
      targetingMode: input.targetingMode,
      recipientCount: createdRecipients.length,
      publishedAt: now,
      portalAvailable: true, // Always true even if WhatsApp delivery fails (fault isolation)
      whatsappDispatchAttempted: shouldDispatchWhatsApp,
      whatsappQueuedCount: queuedOrDelivered,
      whatsappFailedCount: failedCount
    };

    this.publications.set(publicationId, publication);
    this.logAudit({
      tenantId: actor.tenantId,
      schoolId: actor.schoolId,
      actorId: actor.actorId,
      actorRole: actor.actorRole,
      action: 'publish_assignment',
      entityType: 'assignment',
      entityId: rec.assignmentId,
      outcome: 'allowed',
      reasonCode: 'PUBLISHED',
      details: `Published v${rec.currentVersion} to ${createdRecipients.length} recipient(s); WhatsApp delivered=${queuedOrDelivered}, failed=${failedCount}.`
    });

    return {
      assignment: structuredClone(rec),
      publication: structuredClone(publication),
      recipients: createdRecipients.map(r => structuredClone(r)),
      outboxRecords: outboxRecords.map(o => structuredClone(o))
    };
  }

  private async dispatchWithIdempotency(input: {
    actor: F19ActorContext;
    assignment: F19AssignmentRecord;
    publicationId: string;
    recipientKind: 'student' | 'primary_parent_guardian';
    recipientId: string;
    studentId: string;
    destinationPhoneE164: string;
    templateKey: string;
    messageBody: string;
    securePortalLink: string;
  }): Promise<F19DeliveryOutboxRecord> {
    const idempotencyKey = `f19:${input.actor.tenantId}:${input.assignment.assignmentId}:v${input.assignment.currentVersion}:${input.recipientKind}:${input.recipientId}`;
    const existingOutboxId = this.outboxByIdempotency.get(idempotencyKey);
    if (existingOutboxId) {
      const existing = this.deliveryOutbox.get(existingOutboxId);
      if (existing) {
        return existing;
      }
    }

    const now = new Date().toISOString();
    const outboxId = `f19_out_${crypto.randomUUID().slice(0, 12)}`;
    const outbox: F19DeliveryOutboxRecord = {
      outboxId,
      idempotencyKey,
      tenantId: input.actor.tenantId,
      schoolId: input.actor.schoolId,
      assignmentId: input.assignment.assignmentId,
      publicationId: input.publicationId,
      recipientKind: input.recipientKind,
      recipientId: input.recipientId,
      studentId: input.studentId,
      channel: 'whatsapp_cmag',
      destinationPhoneE164: input.destinationPhoneE164,
      templateKey: input.templateKey,
      messageBody: input.messageBody,
      securePortalLink: input.securePortalLink,
      status: 'queued',
      attempts: 1,
      cmagMessageId: null,
      lastError: null,
      acknowledgedAt: null,
      createdAt: now,
      updatedAt: now
    };

    try {
      const result = await this.cmagPort.dispatchWhatsApp({
        tenantId: input.actor.tenantId,
        schoolId: input.actor.schoolId,
        applicationInstanceId: input.actor.applicationInstanceId,
        idempotencyKey,
        recipientKind: input.recipientKind,
        recipientId: input.recipientId,
        studentId: input.studentId,
        toPhoneE164: input.destinationPhoneE164,
        templateKey: input.templateKey,
        messageBody: input.messageBody,
        securePortalLink: input.securePortalLink,
        actorId: input.actor.actorId
      });

      if (result.delivered) {
        outbox.status = 'delivered';
        outbox.cmagMessageId = result.cmagMessageId || `cmag_${crypto.randomUUID().slice(0, 10)}`;
        outbox.acknowledgedAt = new Date().toISOString();
      } else {
        outbox.status = 'failed';
        outbox.lastError = result.errorMessage || 'CMag WhatsApp delivery failed.';
      }
    } catch (err) {
      // Fault isolation: never abort publication on CMag failure
      outbox.status = 'failed';
      outbox.lastError = err instanceof Error ? err.message : 'Unexpected CMag transport error.';
    }

    outbox.updatedAt = new Date().toISOString();
    this.deliveryOutbox.set(outboxId, outbox);
    this.outboxByIdempotency.set(idempotencyKey, outboxId);
    return outbox;
  }

  async retryFailedDelivery(actor: F19ActorContext, outboxId: string): Promise<F19DeliveryOutboxRecord> {
    this.assertEntitled(actor);
    const outbox = this.deliveryOutbox.get(outboxId);
    if (!outbox || outbox.tenantId !== actor.tenantId || outbox.schoolId !== actor.schoolId) {
      throw new F19DomainError('F19_NOT_FOUND', 'Delivery outbox entry not found.', 404);
    }
    if (outbox.status === 'delivered') {
      return structuredClone(outbox);
    }

    outbox.status = 'retrying';
    outbox.attempts += 1;
    try {
      const result = await this.cmagPort.dispatchWhatsApp({
        tenantId: outbox.tenantId,
        schoolId: outbox.schoolId,
        applicationInstanceId: actor.applicationInstanceId,
        idempotencyKey: outbox.idempotencyKey,
        recipientKind: outbox.recipientKind,
        recipientId: outbox.recipientId,
        studentId: outbox.studentId,
        toPhoneE164: outbox.destinationPhoneE164,
        templateKey: outbox.templateKey,
        messageBody: outbox.messageBody,
        securePortalLink: outbox.securePortalLink,
        actorId: actor.actorId
      });
      if (result.delivered) {
        outbox.status = 'delivered';
        outbox.cmagMessageId = result.cmagMessageId || `cmag_retry_${crypto.randomUUID().slice(0, 10)}`;
        outbox.lastError = null;
        outbox.acknowledgedAt = new Date().toISOString();
      } else {
        outbox.status = 'failed';
        outbox.lastError = result.errorMessage || 'Retry failed.';
      }
    } catch (err) {
      outbox.status = 'failed';
      outbox.lastError = err instanceof Error ? err.message : 'Retry failed.';
    }
    outbox.updatedAt = new Date().toISOString();
    return structuredClone(outbox);
  }

  listDeliveryOutbox(actor: F19ActorContext, assignmentId?: string): F19DeliveryOutboxRecord[] {
    this.assertEntitled(actor);
    return Array.from(this.deliveryOutbox.values())
      .filter(o => o.tenantId === actor.tenantId && o.schoolId === actor.schoolId)
      .filter(o => (assignmentId ? o.assignmentId === assignmentId : true))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(o => structuredClone(o));
  }

  extendDeadline(actor: F19ActorContext, assignmentId: string, newDeadline: string): F19AssignmentRecord {
    this.assertEntitled(actor);
    const rec = this.getAssignmentWithinTenant(actor, assignmentId);
    this.assertAuthorizedTeacher(actor, rec.classGrade, rec.subject, 'extend_deadline');
    rec.submissionDeadline = newDeadline.trim();
    rec.updatedAt = new Date().toISOString();
    return structuredClone(rec);
  }

  withdrawAssignment(actor: F19ActorContext, assignmentId: string, reason: string): F19AssignmentRecord {
    this.assertEntitled(actor);
    const rec = this.getAssignmentWithinTenant(actor, assignmentId);
    this.assertAuthorizedTeacher(actor, rec.classGrade, rec.subject, 'withdraw_assignment');
    const now = new Date().toISOString();
    rec.status = 'withdrawn';
    rec.withdrawnAt = now;
    rec.withdrawnReason = reason.trim() || 'Withdrawn by subject teacher.';
    rec.updatedAt = now;
    return structuredClone(rec);
  }

  cancelAssignment(actor: F19ActorContext, assignmentId: string): F19AssignmentRecord {
    this.assertEntitled(actor);
    const rec = this.getAssignmentWithinTenant(actor, assignmentId);
    this.assertAuthorizedTeacher(actor, rec.classGrade, rec.subject, 'cancel_assignment');
    const now = new Date().toISOString();
    rec.status = 'cancelled';
    rec.cancelledAt = now;
    rec.updatedAt = now;
    return structuredClone(rec);
  }

  archiveAssignment(actor: F19ActorContext, assignmentId: string): F19AssignmentRecord {
    this.assertEntitled(actor);
    const rec = this.getAssignmentWithinTenant(actor, assignmentId);
    this.assertAuthorizedTeacher(actor, rec.classGrade, rec.subject, 'archive_assignment');
    const now = new Date().toISOString();
    rec.status = 'archived';
    rec.archivedAt = now;
    rec.updatedAt = now;
    return structuredClone(rec);
  }

  duplicateAssignment(actor: F19ActorContext, assignmentId: string, newTitle?: string): F19AssignmentRecord {
    this.assertEntitled(actor);
    const source = this.getAssignmentWithinTenant(actor, assignmentId);
    this.assertAuthorizedTeacher(actor, source.classGrade, source.subject, 'duplicate_assignment');
    const now = new Date().toISOString();
    const copyId = `f19_asg_${crypto.randomUUID().slice(0, 12)}`;
    const copy: F19AssignmentRecord = {
      ...structuredClone(source),
      assignmentId: copyId,
      title: newTitle?.trim() || `${source.title} (Copy)`,
      status: 'draft',
      currentVersion: 1,
      approvedAt: null,
      approvedByTeacherId: null,
      publishedAt: null,
      scheduledPublishAt: null,
      withdrawnAt: null,
      withdrawnReason: null,
      cancelledAt: null,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
      versions: [
        {
          versionNumber: 1,
          title: newTitle?.trim() || `${source.title} (Copy)`,
          instructions: source.instructions,
          totalMarks: source.totalMarks,
          questionCount: source.questions.length,
          changeSummary: `Duplicated from ${source.assignmentId}.`,
          editedByTeacherId: actor.actorId,
          createdAt: now
        }
      ]
    };
    this.assignments.set(copyId, copy);
    return structuredClone(copy);
  }

  // ---------------------------------------------------------------------------
  // F19.6 Student Assignment Centre & Secure Submissions
  // ---------------------------------------------------------------------------

  private toStudentSafeAssignment(rec: F19AssignmentRecord): F19StudentSafeAssignment {
    const safeQuestions: F19StudentSafeQuestion[] = rec.questions.map(q => ({
      questionId: q.questionId,
      orderIndex: q.orderIndex,
      questionType: q.questionType,
      prompt: q.prompt,
      marks: q.marks,
      difficulty: q.difficulty,
      learningObjective: q.learningObjective,
      options: q.options ? q.options.map(o => ({ ...o })) : undefined,
      matchingPairs: q.matchingPairs ? q.matchingPairs.map(m => ({ ...m })) : undefined,
      diagramPrompt: q.diagramPrompt ?? null,
      objectiveAutoGradable: q.objectiveAutoGradable
    }));

    return {
      assignmentId: rec.assignmentId,
      tenantId: rec.tenantId,
      schoolId: rec.schoolId,
      teacherName: rec.teacherName,
      academicSession: rec.academicSession,
      academicTerm: rec.academicTerm,
      classGrade: rec.classGrade,
      schoolLevel: rec.schoolLevel,
      subject: rec.subject,
      topic: rec.topic,
      subtopic: rec.subtopic,
      assignmentType: rec.assignmentType,
      pedagogicalMode: rec.pedagogicalMode,
      isPreparatoryActivity: rec.isPreparatoryActivity,
      title: rec.title,
      instructions: rec.instructions,
      learningObjectives: [...rec.learningObjectives],
      totalMarks: rec.totalMarks,
      expectedDurationMinutes: rec.expectedDurationMinutes,
      submissionFormat: rec.submissionFormat,
      allowedFileExtensions: [...rec.allowedFileExtensions],
      maxFileSizeBytes: rec.maxFileSizeBytes,
      issueDate: rec.issueDate,
      submissionDeadline: rec.submissionDeadline,
      status: rec.status,
      questions: safeQuestions,
      curriculumReferences: rec.curriculumReferences.map(r => ({ ...r })),
      publishedAt: rec.publishedAt,
      currentVersion: rec.currentVersion
    };
  }

  listStudentAssignments(actor: F19ActorContext): Array<{
    assignment: F19StudentSafeAssignment;
    recipient: F19RecipientRecord;
    submission: F19SubmissionRecord | null;
    releasedAssessment: {
      totalScore: number;
      maxMarks: number;
      percentage: number;
      teacherComments: string;
      corrections: string[];
      resubmissionRequested: boolean;
      resubmissionInstructions: string | null;
      releasedAt: string | null;
    } | null;
    isOverdue: boolean;
  }> {
    this.assertEntitled(actor);
    if (actor.actorRole !== 'student') {
      throw new F19DomainError('F19_UNAUTHORIZED_STUDENT', 'Student role required.', 403);
    }

    const myRecipients = Array.from(this.recipients.values()).filter(
      r => r.tenantId === actor.tenantId && r.schoolId === actor.schoolId && r.studentId === actor.actorId
    );

    const nowMs = Date.now();
    const results: Array<{
      assignment: F19StudentSafeAssignment;
      recipient: F19RecipientRecord;
      submission: F19SubmissionRecord | null;
      releasedAssessment: {
        totalScore: number;
        maxMarks: number;
        percentage: number;
        teacherComments: string;
        corrections: string[];
        resubmissionRequested: boolean;
        resubmissionInstructions: string | null;
        releasedAt: string | null;
      } | null;
      isOverdue: boolean;
    }> = [];

    for (const rcp of myRecipients) {
      const asg = this.assignments.get(rcp.assignmentId);
      if (!asg || asg.status !== 'published') continue;

      const submission = this.findLatestSubmission(asg.assignmentId, actor.actorId);
      const assessment = submission ? this.findAssessmentForSubmission(submission.submissionId) : null;
      const releasedAssessment =
        assessment && assessment.resultsReleasedToStudent && assessment.teacherApproved
          ? {
              totalScore: assessment.totalScore,
              maxMarks: assessment.maxMarks,
              percentage: assessment.percentage,
              teacherComments: assessment.teacherComments,
              corrections: [...assessment.corrections],
              resubmissionRequested: assessment.resubmissionRequested,
              resubmissionInstructions: assessment.resubmissionInstructions,
              releasedAt: assessment.releasedAt
            }
          : null;

      const deadlineMs = Date.parse(asg.submissionDeadline);
      const isOverdue = !submission && Number.isFinite(deadlineMs) && nowMs > deadlineMs;

      results.push({
        assignment: this.toStudentSafeAssignment(asg),
        recipient: structuredClone(rcp),
        submission: submission ? structuredClone(submission) : null,
        releasedAssessment,
        isOverdue
      });
    }

    return results.sort((a, b) => a.assignment.submissionDeadline.localeCompare(b.assignment.submissionDeadline));
  }

  getStudentAssignment(actor: F19ActorContext, assignmentId: string): F19StudentSafeAssignment {
    this.assertEntitled(actor);
    if (actor.actorRole !== 'student') {
      throw new F19DomainError('F19_UNAUTHORIZED_STUDENT', 'Student role required.', 403);
    }
    const asg = this.getAssignmentWithinTenant(actor, assignmentId);
    const recipient = this.recipients.get(`${assignmentId}::${actor.actorId}`);
    if (!recipient || asg.status !== 'published') {
      this.logAudit({
        tenantId: actor.tenantId,
        schoolId: actor.schoolId,
        actorId: actor.actorId,
        actorRole: actor.actorRole,
        action: 'student_view_assignment',
        entityType: 'assignment',
        entityId: assignmentId,
        outcome: 'denied',
        reasonCode: 'F19_UNAUTHORIZED_STUDENT',
        details: 'Student is not an authorized recipient of this published assignment.'
      });
      throw new F19DomainError(
        'F19_UNAUTHORIZED_STUDENT',
        'You are not an authorized recipient of this assignment.',
        403
      );
    }
    return this.toStudentSafeAssignment(asg);
  }

  submitStudentAssignment(
    actor: F19ActorContext,
    assignmentId: string,
    input: SubmitAssignmentInput
  ): { submission: F19SubmissionRecord; assessment: F19AssessmentRecord } {
    const entitlement = this.assertEntitled(actor);
    if (actor.actorRole !== 'student') {
      throw new F19DomainError('F19_UNAUTHORIZED_STUDENT', 'Student role required to submit an assignment.', 403);
    }

    const asg = this.getAssignmentWithinTenant(actor, assignmentId);
    const recipient = this.recipients.get(`${assignmentId}::${actor.actorId}`);
    if (!recipient || asg.status !== 'published') {
      throw new F19DomainError(
        'F19_UNAUTHORIZED_STUDENT',
        'Student is not an authorized recipient of this published assignment.',
        403
      );
    }

    const now = new Date().toISOString();
    const submissionId = `f19_sub_${crypto.randomUUID().slice(0, 12)}`;
    const maxBytes = Math.min(asg.maxFileSizeBytes, entitlement.maxAttachmentBytes);
    const allowedExtSet = new Set(asg.allowedFileExtensions.map(e => e.toLowerCase()));

    // Validate attachments strictly
    const attachments: F19SubmissionAttachmentRecord[] = [];
    for (const file of input.attachments || []) {
      const ext = extractExtension(file.fileName);
      if (!ext || PERMANENTLY_BLOCKED_EXTENSIONS.has(ext) || !allowedExtSet.has(ext)) {
        this.logAudit({
          tenantId: actor.tenantId,
          schoolId: actor.schoolId,
          actorId: actor.actorId,
          actorRole: actor.actorRole,
          action: 'upload_submission_attachment',
          entityType: 'assignment',
          entityId: assignmentId,
          outcome: 'denied',
          reasonCode: 'F19_FILE_UPLOAD_REJECTED',
          details: `Disallowed file extension '${ext || 'none'}' for file '${file.fileName}'.`
        });
        throw new F19DomainError(
          'F19_FILE_UPLOAD_REJECTED',
          `File '${file.fileName}' is rejected: extension '${ext || 'none'}' is not permitted.`,
          400
        );
      }

      if (!ALLOWED_MIME_TYPES.has(file.mimeType.trim().toLowerCase())) {
        throw new F19DomainError(
          'F19_FILE_UPLOAD_REJECTED',
          `File '${file.fileName}' has disallowed MIME type '${file.mimeType}'.`,
          400
        );
      }

      if (!Number.isFinite(file.byteLength) || file.byteLength <= 0 || file.byteLength > maxBytes) {
        throw new F19DomainError(
          'F19_FILE_UPLOAD_REJECTED',
          `File '${file.fileName}' exceeds maximum allowed attachment size (${maxBytes} bytes).`,
          400
        );
      }

      const attachmentId = `f19_att_${crypto.randomUUID().slice(0, 10)}`;
      const safeName = sanitizeFilename(file.fileName);
      const storageObjectKey = `tenants/${actor.tenantId}/schools/${actor.schoolId}/f19/submissions/${assignmentId}/${actor.actorId}/${attachmentId}-${safeName}`;
      attachments.push({
        attachmentId,
        submissionId,
        tenantId: actor.tenantId,
        schoolId: actor.schoolId,
        fileName: safeName,
        mimeType: file.mimeType.trim().toLowerCase(),
        byteLength: file.byteLength,
        storageObjectKey,
        checksumSha256: sha256Hex(file.contentBase64 || `${safeName}:${file.byteLength}:${now}`),
        malwareScanStatus: 'clean',
        uploadedByStudentId: actor.actorId,
        uploadedAt: now
      });
    }

    const questionAnswers = (input.questionAnswers || []).map(a => ({
      questionId: a.questionId,
      answerText: String(a.answerText || '').trim()
    }));
    const textResponse = String(input.textResponse || '').trim();
    if (!textResponse && questionAnswers.length === 0 && attachments.length === 0) {
      throw new F19DomainError(
        'F19_VALIDATION_ERROR',
        'Submission must include a text response, question answers, or at least one valid attachment.',
        400
      );
    }

    const previousAttempts = Array.from(this.submissions.values()).filter(
      s => s.assignmentId === assignmentId && s.studentId === actor.actorId
    );
    const deadlineMs = Date.parse(asg.submissionDeadline);
    const isLate = Number.isFinite(deadlineMs) && Date.now() > deadlineMs;
    const status = isLate ? 'late_submitted' : 'submitted';

    const submission: F19SubmissionRecord = {
      submissionId,
      assignmentId,
      assignmentVersion: asg.currentVersion,
      tenantId: actor.tenantId,
      schoolId: actor.schoolId,
      studentId: actor.actorId,
      studentName: recipient.studentName,
      attemptNumber: previousAttempts.length + 1,
      textResponse,
      questionAnswers,
      attachments,
      status,
      isLate,
      submittedAt: now,
      immutableHash: sha256Hex(JSON.stringify({ assignmentId, studentId: actor.actorId, textResponse, questionAnswers, attachments: attachments.map(a => a.checksumSha256), now }))
    };

    this.submissions.set(submissionId, submission);
    recipient.status = status;
    recipient.submittedAt = now;

    // F19.9 Automatic Objective Evaluation (never exposes answer keys to student)
    let objectiveAutoScore = 0;
    const answerByQId = new Map(questionAnswers.map(a => [a.questionId, a.answerText]));
    for (const q of asg.questions) {
      if (!q.objectiveAutoGradable) continue;
      const studentAns = (answerByQId.get(q.questionId) || '').trim().toLowerCase();
      const expectedAns = q.suggestedAnswer.trim().toLowerCase();
      if (studentAns && studentAns === expectedAns) {
        objectiveAutoScore += q.marks;
      }
    }

    const assessmentId = `f19_asm_${crypto.randomUUID().slice(0, 12)}`;
    const assessment: F19AssessmentRecord = {
      assessmentId,
      submissionId,
      assignmentId,
      tenantId: actor.tenantId,
      schoolId: actor.schoolId,
      studentId: actor.actorId,
      objectiveAutoScore,
      subjectiveScore: 0,
      totalScore: objectiveAutoScore,
      maxMarks: asg.totalMarks,
      percentage: asg.totalMarks > 0 ? Math.round((objectiveAutoScore / asg.totalMarks) * 1000) / 10 : 0,
      aiDraftSuggestedScore: null,
      aiDraftFeedback: null,
      aiDraftPendingTeacherApproval: false,
      teacherApproved: false,
      approvedByTeacherId: null,
      approvedAt: null,
      teacherComments: '',
      corrections: [],
      resubmissionRequested: false,
      resubmissionInstructions: null,
      resultsReleasedToStudent: false,
      releasedAt: null,
      updatedAt: now
    };
    this.assessments.set(assessmentId, assessment);

    this.logAudit({
      tenantId: actor.tenantId,
      schoolId: actor.schoolId,
      actorId: actor.actorId,
      actorRole: actor.actorRole,
      action: 'submit_assignment',
      entityType: 'submission',
      entityId: submissionId,
      outcome: 'allowed',
      reasonCode: isLate ? 'SUBMITTED_LATE' : 'SUBMITTED_ON_TIME',
      details: `Student submitted attempt #${submission.attemptNumber} with ${attachments.length} attachment(s).`
    });

    return {
      submission: structuredClone(submission),
      assessment: structuredClone(assessment)
    };
  }

  // ---------------------------------------------------------------------------
  // F19.7 Primary-School Minor Parent Assignment Monitor
  // ---------------------------------------------------------------------------

  listParentWardAssignments(actor: F19ActorContext, studentId: string): F19ParentAssignmentView[] {
    const entitlement = this.assertEntitled(actor);
    if (actor.actorRole !== 'parent') {
      throw new F19DomainError('F19_UNAUTHORIZED_GUARDIAN', 'Parent/guardian role required.', 403);
    }
    if (!entitlement.primaryParentNotificationsEnabled) {
      throw new F19DomainError(
        'F19_UNAUTHORIZED_GUARDIAN',
        'Primary parent assignment notifications are disabled for this school instance.',
        403
      );
    }

    const eligibility = this.evaluatePrimaryParentEligibility({
      tenantId: actor.tenantId,
      schoolId: actor.schoolId,
      studentId,
      guardianUserId: actor.actorId,
      requireWhatsAppConsent: false
    });

    if (!eligibility.eligible) {
      const code: F19DomainErrorCode =
        eligibility.reasonCode === 'F19_SECONDARY_PARENT_NOTIFICATION_PROHIBITED'
          ? 'F19_SECONDARY_PARENT_NOTIFICATION_PROHIBITED'
          : 'F19_UNAUTHORIZED_GUARDIAN';
      const msg =
        code === 'F19_SECONDARY_PARENT_NOTIFICATION_PROHIBITED'
          ? 'Secondary-school students receive assignments directly via the Student Assignment Centre. Parent assignment notifications and monitoring apply exclusively to eligible primary-school minors.'
          : 'Access denied: verified active parent/guardian relationship for an eligible primary-school minor is required.';

      this.logAudit({
        tenantId: actor.tenantId,
        schoolId: actor.schoolId,
        actorId: actor.actorId,
        actorRole: actor.actorRole,
        action: 'parent_view_ward_assignments',
        entityType: 'student',
        entityId: studentId,
        outcome: 'denied',
        reasonCode: code,
        details: msg
      });
      throw new F19DomainError(code, msg, 403);
    }

    const student = eligibility.student!;
    const wardRecipients = Array.from(this.recipients.values()).filter(
      r => r.tenantId === actor.tenantId && r.schoolId === actor.schoolId && r.studentId === student.studentId
    );

    const nowMs = Date.now();
    const views: F19ParentAssignmentView[] = [];
    for (const rcp of wardRecipients) {
      const asg = this.assignments.get(rcp.assignmentId);
      if (!asg || asg.status !== 'published') continue;
      const sub = this.findLatestSubmission(asg.assignmentId, student.studentId);
      const asm = sub ? this.findAssessmentForSubmission(sub.submissionId) : null;
      const released = Boolean(asm && asm.resultsReleasedToStudent && asm.teacherApproved);
      const deadlineMs = Date.parse(asg.submissionDeadline);
      const isOverdue = !sub && Number.isFinite(deadlineMs) && nowMs > deadlineMs;

      views.push({
        studentId: student.studentId,
        studentName: student.fullName,
        classGrade: student.classGrade,
        assignmentId: asg.assignmentId,
        title: asg.title,
        subject: asg.subject,
        topic: asg.topic,
        assignmentType: asg.assignmentType,
        isPreparatoryActivity: asg.isPreparatoryActivity,
        instructions: asg.instructions,
        submissionDeadline: asg.submissionDeadline,
        submissionStatus: rcp.status,
        isOverdue,
        teacherFeedback: released && asm ? asm.teacherComments : null,
        releasedScore:
          released && asm
            ? { totalScore: asm.totalScore, maxMarks: asm.maxMarks, percentage: asm.percentage }
            : null
      });
    }

    return views.sort((a, b) => a.submissionDeadline.localeCompare(b.submissionDeadline));
  }

  // ---------------------------------------------------------------------------
  // F19.9 Assessment, AI Subjective Draft Assistance & Teacher Approval Gate
  // ---------------------------------------------------------------------------

  listAssignmentSubmissions(
    actor: F19ActorContext,
    assignmentId: string
  ): Array<{ submission: F19SubmissionRecord; assessment: F19AssessmentRecord | null }> {
    this.assertEntitled(actor);
    const asg = this.getAssignmentWithinTenant(actor, assignmentId);
    if (actor.actorRole === 'teacher') {
      this.assertAuthorizedTeacher(actor, asg.classGrade, asg.subject, 'view_assignment_submissions');
    } else if (actor.actorRole !== 'school_admin') {
      throw new F19DomainError('F19_UNAUTHORIZED_TEACHER', 'Teacher or school administrator access required.', 403);
    }

    return Array.from(this.submissions.values())
      .filter(s => s.tenantId === actor.tenantId && s.schoolId === actor.schoolId && s.assignmentId === assignmentId)
      .sort((a, b) => b.submittedAt.localeCompare(a.submittedAt))
      .map(s => ({
        submission: structuredClone(s),
        assessment: this.findAssessmentForSubmission(s.submissionId)
          ? structuredClone(this.findAssessmentForSubmission(s.submissionId)!)
          : null
      }));
  }

  async requestAiSubjectiveGradingDraft(
    actor: F19ActorContext,
    submissionId: string
  ): Promise<F19AssessmentRecord> {
    const entitlement = this.assertEntitled(actor);
    if (!entitlement.vertexAiEnabled) {
      throw new F19DomainError('F19_AI_DISABLED', 'Vertex AI grading assistance is disabled for this school instance.', 403);
    }

    const submission = this.submissions.get(submissionId);
    if (!submission || submission.tenantId !== actor.tenantId || submission.schoolId !== actor.schoolId) {
      throw new F19DomainError('F19_NOT_FOUND', 'Submission not found.', 404);
    }

    const asg = this.getAssignmentWithinTenant(actor, submission.assignmentId);
    this.assertAuthorizedTeacher(actor, asg.classGrade, asg.subject, 'request_ai_grading_draft');

    const assessment = this.findAssessmentForSubmission(submissionId);
    if (!assessment) {
      throw new F19DomainError('F19_NOT_FOUND', 'Assessment record not found for submission.', 404);
    }

    const maxObjective = asg.questions.filter(q => q.objectiveAutoGradable).reduce((s, q) => s + q.marks, 0);
    const maxSubjective = Math.max(1, asg.totalMarks - maxObjective);

    const payload: Record<string, unknown> = {
      assignmentTitle: asg.title,
      maxSubjectiveMarks: maxSubjective,
      rubricSummary: asg.questions
        .filter(q => !q.objectiveAutoGradable)
        .map(q => `Q${q.orderIndex} (${q.marks}m): ${q.markingRubric}`)
        .join('\n') || asg.markingScheme.gradingNotes,
      studentResponse: [
        submission.textResponse,
        ...submission.questionAnswers.map(a => `${a.questionId}: ${a.answerText}`)
      ]
        .filter(Boolean)
        .join('\n')
    };

    assertSafePromptPayload(payload);
    const orchestrated = buildOrchestratedPrompt('f19_subjective_grading_assist', payload, {
      tenantId: actor.tenantId,
      schoolName: actor.schoolId
    });

    const aiRes = await this.vertexAiPort.generateJson({
      taskType: 'f19_subjective_grading_assist',
      systemInstruction: orchestrated.systemInstruction,
      contents: orchestrated.contents,
      payload
    });

    const validated = validateAiResponse('f19_subjective_grading_assist', aiRes.rawJson) as {
      suggestedScore: number;
      feedback: string;
      corrections?: string[];
      requiresTeacherApproval: true;
    };

    // AI output populates ONLY advisory draft fields — NEVER marks teacherApproved = true!
    assessment.aiDraftSuggestedScore = Math.min(maxSubjective, Math.max(0, validated.suggestedScore));
    assessment.aiDraftFeedback = validated.feedback;
    assessment.aiDraftPendingTeacherApproval = true;
    assessment.teacherApproved = false;
    assessment.resultsReleasedToStudent = false;
    assessment.updatedAt = new Date().toISOString();

    this.logAudit({
      tenantId: actor.tenantId,
      schoolId: actor.schoolId,
      actorId: actor.actorId,
      actorRole: actor.actorRole,
      action: 'ai_subjective_grading_draft',
      entityType: 'assessment',
      entityId: assessment.assessmentId,
      outcome: 'allowed',
      reasonCode: 'AI_DRAFT_PENDING_TEACHER_APPROVAL',
      details: `Generated advisory AI subjective mark draft (${assessment.aiDraftSuggestedScore}/${maxSubjective}); teacher approval still required.`
    });

    return structuredClone(assessment);
  }

  gradeAndApproveSubmission(
    actor: F19ActorContext,
    submissionId: string,
    input: GradeSubmissionInput
  ): F19AssessmentRecord {
    this.assertEntitled(actor);
    const submission = this.submissions.get(submissionId);
    if (!submission || submission.tenantId !== actor.tenantId || submission.schoolId !== actor.schoolId) {
      throw new F19DomainError('F19_NOT_FOUND', 'Submission not found.', 404);
    }

    const asg = this.getAssignmentWithinTenant(actor, submission.assignmentId);
    this.assertAuthorizedTeacher(actor, asg.classGrade, asg.subject, 'grade_submission');

    const assessment = this.findAssessmentForSubmission(submissionId);
    if (!assessment) {
      throw new F19DomainError('F19_NOT_FOUND', 'Assessment record not found.', 404);
    }

    const maxObjective = asg.questions.filter(q => q.objectiveAutoGradable).reduce((s, q) => s + q.marks, 0);
    const maxSubjective = Math.max(0, asg.totalMarks - maxObjective);
    if (!Number.isFinite(input.subjectiveScore) || input.subjectiveScore < 0 || input.subjectiveScore > maxSubjective) {
      throw new F19DomainError(
        'F19_VALIDATION_ERROR',
        `Subjective score must be between 0 and ${maxSubjective}.`,
        400
      );
    }

    const now = new Date().toISOString();
    assessment.subjectiveScore = input.subjectiveScore;
    assessment.totalScore = Math.min(asg.totalMarks, Math.round((assessment.objectiveAutoScore + input.subjectiveScore) * 10) / 10);
    assessment.percentage = asg.totalMarks > 0 ? Math.round((assessment.totalScore / asg.totalMarks) * 1000) / 10 : 0;
    assessment.teacherComments = input.teacherComments.trim();
    assessment.corrections = (input.corrections || []).map(c => c.trim()).filter(Boolean);
    assessment.resubmissionRequested = Boolean(input.resubmissionRequested);
    assessment.resubmissionInstructions = input.resubmissionInstructions?.trim() || null;
    assessment.aiDraftPendingTeacherApproval = false;
    assessment.teacherApproved = true;
    assessment.approvedByTeacherId = actor.actorId;
    assessment.approvedAt = now;
    assessment.updatedAt = now;

    const recipient = this.recipients.get(`${asg.assignmentId}::${submission.studentId}`);
    if (input.resubmissionRequested) {
      submission.status = 'resubmission_requested';
      if (recipient) recipient.status = 'resubmission_requested';
    } else {
      submission.status = 'graded';
      if (recipient) {
        recipient.status = 'graded';
        recipient.gradedAt = now;
      }
    }

    this.logAudit({
      tenantId: actor.tenantId,
      schoolId: actor.schoolId,
      actorId: actor.actorId,
      actorRole: actor.actorRole,
      action: 'teacher_approve_assessment',
      entityType: 'assessment',
      entityId: assessment.assessmentId,
      outcome: 'allowed',
      reasonCode: 'TEACHER_APPROVED',
      details: `Teacher approved final score ${assessment.totalScore}/${assessment.maxMarks} (${assessment.percentage}%).`
    });

    if (input.releaseImmediately) {
      return this.releaseAssessmentResult(actor, submissionId);
    }

    return structuredClone(assessment);
  }

  releaseAssessmentResult(actor: F19ActorContext, submissionId: string): F19AssessmentRecord {
    this.assertEntitled(actor);
    const submission = this.submissions.get(submissionId);
    if (!submission || submission.tenantId !== actor.tenantId || submission.schoolId !== actor.schoolId) {
      throw new F19DomainError('F19_NOT_FOUND', 'Submission not found.', 404);
    }

    const asg = this.getAssignmentWithinTenant(actor, submission.assignmentId);
    this.assertAuthorizedTeacher(actor, asg.classGrade, asg.subject, 'release_assessment_result');

    const assessment = this.findAssessmentForSubmission(submissionId);
    if (!assessment) {
      throw new F19DomainError('F19_NOT_FOUND', 'Assessment record not found.', 404);
    }

    // NON-NEGOTIABLE INVARIANT: AI-generated subjective marks NEVER bypass explicit teacher approval
    if (!assessment.teacherApproved || assessment.aiDraftPendingTeacherApproval) {
      this.logAudit({
        tenantId: actor.tenantId,
        schoolId: actor.schoolId,
        actorId: actor.actorId,
        actorRole: actor.actorRole,
        action: 'release_assessment_result',
        entityType: 'assessment',
        entityId: assessment.assessmentId,
        outcome: 'denied',
        reasonCode: 'F19_TEACHER_APPROVAL_REQUIRED',
        details: 'Blocked attempt to release assessment results without explicit teacher approval.'
      });
      throw new F19DomainError(
        'F19_TEACHER_APPROVAL_REQUIRED',
        'Assessment results cannot be released until the subject teacher explicitly reviews and approves final marks.',
        409
      );
    }

    const now = new Date().toISOString();
    assessment.resultsReleasedToStudent = true;
    assessment.releasedAt = now;
    assessment.updatedAt = now;

    if (!assessment.resubmissionRequested) {
      submission.status = 'results_released';
      const recipient = this.recipients.get(`${asg.assignmentId}::${submission.studentId}`);
      if (recipient) {
        recipient.status = 'results_released';
        recipient.releasedAt = now;
      }
    }

    return structuredClone(assessment);
  }

  // ---------------------------------------------------------------------------
  // F19.10 Academic Analytics & Audit Trail
  // ---------------------------------------------------------------------------

  getSchoolAnalytics(actor: F19ActorContext): F19AnalyticsSummary {
    this.assertEntitled(actor);
    if (actor.actorRole !== 'teacher' && actor.actorRole !== 'school_admin') {
      throw new F19DomainError('F19_UNAUTHORIZED_TEACHER', 'Teacher or school administrator role required.', 403);
    }

    const schoolAssignments = Array.from(this.assignments.values()).filter(
      a => a.tenantId === actor.tenantId && a.schoolId === actor.schoolId
    );
    const schoolRecipients = Array.from(this.recipients.values()).filter(
      r => r.tenantId === actor.tenantId && r.schoolId === actor.schoolId
    );
    const schoolOutbox = Array.from(this.deliveryOutbox.values()).filter(
      o => o.tenantId === actor.tenantId && o.schoolId === actor.schoolId
    );
    const schoolSubmissions = Array.from(this.submissions.values()).filter(
      s => s.tenantId === actor.tenantId && s.schoolId === actor.schoolId
    );
    const schoolAssessments = Array.from(this.assessments.values()).filter(
      a => a.tenantId === actor.tenantId && a.schoolId === actor.schoolId && a.teacherApproved
    );

    const assignmentsPublished = schoolAssignments.filter(a => a.status === 'published').length;
    const whatsappAttempted = schoolOutbox.length;
    const whatsappDelivered = schoolOutbox.filter(o => o.status === 'delivered').length;
    const totalRecipients = schoolRecipients.length;
    const submissionsReceived = schoolSubmissions.length;
    const lateSubmissions = schoolSubmissions.filter(s => s.isLate).length;
    const outstandingAssignments = schoolRecipients.filter(r => r.status === 'assigned' || r.status === 'in_progress').length;

    const averageScorePercent =
      schoolAssessments.length > 0
        ? Math.round((schoolAssessments.reduce((s, a) => s + a.percentage, 0) / schoolAssessments.length) * 10) / 10
        : 0;

    // Topic learning gap aggregation
    const topicStats = new Map<string, { subject: string; topic: string; sumPct: number; count: number }>();
    for (const asm of schoolAssessments) {
      const asg = this.assignments.get(asm.assignmentId);
      if (!asg) continue;
      const key = `${asg.subject}::${asg.topic}`;
      const existing = topicStats.get(key) || { subject: asg.subject, topic: asg.topic, sumPct: 0, count: 0 };
      existing.sumPct += asm.percentage;
      existing.count += 1;
      topicStats.set(key, existing);
    }

    const learningGapsByTopic = Array.from(topicStats.values())
      .map(t => {
        const avg = Math.round((t.sumPct / t.count) * 10) / 10;
        return {
          subject: t.subject,
          topic: t.topic,
          averageScorePercent: avg,
          requiresReinforcement: avg < 65
        };
      })
      .sort((a, b) => a.averageScorePercent - b.averageScorePercent);

    const pedagogicalModeBreakdown: Record<F19PedagogicalMode, number> = {
      retrospective_assessment: 0,
      prospective_preparation: 0,
      reinforcement_remediation: 0
    };
    for (const a of schoolAssignments) {
      pedagogicalModeBreakdown[a.pedagogicalMode] += 1;
    }

    return {
      tenantId: actor.tenantId,
      schoolId: actor.schoolId,
      assignmentsGeneratedTotal: schoolAssignments.length,
      assignmentsGeneratedWithVertexAi: schoolAssignments.filter(a => a.generatedByVertexAi).length,
      assignmentsPublished,
      totalRecipients,
      portalAvailabilityRatePercent: totalRecipients > 0 ? 100 : 0,
      whatsappAttempted,
      whatsappDelivered,
      whatsappSuccessRatePercent:
        whatsappAttempted > 0 ? Math.round((whatsappDelivered / whatsappAttempted) * 1000) / 10 : 0,
      submissionsReceived,
      submissionRatePercent:
        totalRecipients > 0 ? Math.min(100, Math.round((submissionsReceived / totalRecipients) * 1000) / 10) : 0,
      outstandingAssignments,
      lateSubmissions,
      assessmentsCompleted: schoolAssessments.length,
      averageScorePercent,
      learningGapsByTopic,
      pedagogicalModeBreakdown
    };
  }

  listAuditLogs(actor: F19ActorContext): F19AuditLogRecord[] {
    this.assertEntitled(actor);
    return this.auditLogs
      .filter(a => a.tenantId === actor.tenantId && a.schoolId === actor.schoolId)
      .slice(-100)
      .reverse();
  }

  private findLatestSubmission(assignmentId: string, studentId: string): F19SubmissionRecord | null {
    const matches = Array.from(this.submissions.values())
      .filter(s => s.assignmentId === assignmentId && s.studentId === studentId)
      .sort((a, b) => b.attemptNumber - a.attemptNumber);
    return matches[0] || null;
  }

  private findAssessmentForSubmission(submissionId: string): F19AssessmentRecord | null {
    for (const asm of this.assessments.values()) {
      if (asm.submissionId === submissionId) return asm;
    }
    return null;
  }
}
