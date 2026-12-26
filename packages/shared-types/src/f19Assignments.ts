/**
 * Canonical Shared Contracts for F19 — Curriculum-Aware Assignment & Homework Management System (AHMS).
 *
 * Architectural Invariants:
 *  - Exclusively a Curriculum Flow school-instance feature under Control Plane provisioning authority.
 *  - Strictly prohibited from Teacher's Suite PWA / F0 individual teacher subscriptions.
 *  - All academic records are school-owned and tenant-isolated (zero central shared F19 academic DB).
 *  - Primary-school minor parent notifications are enforced server-side; secondary-school students
 *    receive assignments directly and are excluded from F19 parent notifications.
 *  - Answer keys and marking schemes are NEVER exposed in student-facing payloads.
 *  - AI-assisted subjective grading NEVER commits unapproved marks to final academic records.
 */

export const F19_FEATURE_CODE = 'F19' as const;
export const F19_FEATURE_ID = 'f19_assignment_homework_management' as const;

export type F19AssignmentType =
  | 'class_assignment'
  | 'daily_homework'
  | 'weekly_homework'
  | 'topic_exercise'
  | 'revision_assignment'
  | 'take_home_assignment'
  | 'research_assignment'
  | 'practical_assignment'
  | 'reading_comprehension'
  | 'project_assignment'
  | 'holiday_assignment';

export type F19QuestionType =
  | 'mcq'
  | 'short_answer'
  | 'essay'
  | 'fill_in_the_gap'
  | 'math_calculation'
  | 'problem_solving'
  | 'matching'
  | 'diagram_exercise'
  | 'practical_exercise'
  | 'research_project';

export type F19PedagogicalMode =
  | 'retrospective_assessment'
  | 'prospective_preparation'
  | 'reinforcement_remediation';

export type F19InstructionalCoverageStatus =
  | 'fully_taught'
  | 'partially_taught'
  | 'not_yet_taught';

export type F19DifficultyLevel = 'foundational' | 'standard' | 'challenging' | 'mixed';

export type F19SubmissionFormat = 'online_text' | 'file_upload' | 'mixed_text_and_file' | 'structured_responses';

export type F19AssignmentStatus =
  | 'draft'
  | 'approved'
  | 'scheduled'
  | 'published'
  | 'withdrawn'
  | 'cancelled'
  | 'archived';

export type F19SchoolLevel = 'primary' | 'junior_secondary' | 'senior_secondary';

export type F19SubmissionStatus =
  | 'assigned'
  | 'in_progress'
  | 'submitted'
  | 'late_submitted'
  | 'resubmission_requested'
  | 'graded'
  | 'results_released';

export interface F19QuestionOption {
  optionId: string;
  label: string;
  text: string;
}

export interface F19QuestionRecord {
  questionId: string;
  orderIndex: number;
  questionType: F19QuestionType;
  prompt: string;
  marks: number;
  difficulty: F19DifficultyLevel;
  learningObjective: string;
  options?: F19QuestionOption[];
  matchingPairs?: Array<{ left: string; right: string }>;
  diagramPrompt?: string | null;
  /** Strictly teacher/marking-side only — stripped before any student or parent response. */
  suggestedAnswer: string;
  markingRubric: string;
  objectiveAutoGradable: boolean;
}

/** Student-safe projection with answer keys & marking rubrics permanently omitted. */
export type F19StudentSafeQuestion = Omit<F19QuestionRecord, 'suggestedAnswer' | 'markingRubric'>;

export interface F19MarkingSchemeRecord {
  schemeId: string;
  totalMarks: number;
  passMark: number;
  gradingNotes: string;
  criteria: Array<{
    criterion: string;
    maxMarks: number;
    guidance: string;
  }>;
}

export interface F19CurriculumReferenceRecord {
  referenceId: string;
  sourceKind:
    | 'nerdc_curriculum'
    | 'scheme_of_work'
    | 'approved_textbook'
    | 'lesson_note'
    | 'f16_lecture_note'
    | 'f17_teaching_guide'
    | 'f18_student_lecture_note';
  sourceId: string;
  title: string;
  authority: string;
  referenceCode?: string | null;
}

export interface F19AssignmentVersionRecord {
  versionNumber: number;
  title: string;
  instructions: string;
  totalMarks: number;
  questionCount: number;
  changeSummary: string;
  editedByTeacherId: string;
  createdAt: string;
}

export interface F19AssignmentRecord {
  assignmentId: string;
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  teacherId: string;
  teacherName: string;
  academicSession: string;
  academicTerm: string;
  classGrade: string;
  schoolLevel: F19SchoolLevel;
  subject: string;
  topic: string;
  subtopic: string | null;
  assignmentType: F19AssignmentType;
  pedagogicalMode: F19PedagogicalMode;
  instructionalCoverage: F19InstructionalCoverageStatus;
  instructionalContextSummary: string;
  isPreparatoryActivity: boolean;
  remediationTargetGaps: string[];
  title: string;
  instructions: string;
  learningObjectives: string[];
  difficulty: F19DifficultyLevel;
  totalMarks: number;
  expectedDurationMinutes: number;
  submissionFormat: F19SubmissionFormat;
  allowedFileExtensions: string[];
  maxFileSizeBytes: number;
  issueDate: string;
  submissionDeadline: string;
  scheduledPublishAt: string | null;
  status: F19AssignmentStatus;
  generatedByVertexAi: boolean;
  aiGatewayRequestId: string | null;
  questions: F19QuestionRecord[];
  markingScheme: F19MarkingSchemeRecord;
  curriculumReferences: F19CurriculumReferenceRecord[];
  currentVersion: number;
  versions: F19AssignmentVersionRecord[];
  approvedAt: string | null;
  approvedByTeacherId: string | null;
  publishedAt: string | null;
  withdrawnAt: string | null;
  withdrawnReason: string | null;
  cancelledAt: string | null;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface F19StudentSafeAssignment {
  assignmentId: string;
  tenantId: string;
  schoolId: string;
  teacherName: string;
  academicSession: string;
  academicTerm: string;
  classGrade: string;
  schoolLevel: F19SchoolLevel;
  subject: string;
  topic: string;
  subtopic: string | null;
  assignmentType: F19AssignmentType;
  pedagogicalMode: F19PedagogicalMode;
  isPreparatoryActivity: boolean;
  title: string;
  instructions: string;
  learningObjectives: string[];
  totalMarks: number;
  expectedDurationMinutes: number;
  submissionFormat: F19SubmissionFormat;
  allowedFileExtensions: string[];
  maxFileSizeBytes: number;
  issueDate: string;
  submissionDeadline: string;
  status: F19AssignmentStatus;
  questions: F19StudentSafeQuestion[];
  curriculumReferences: F19CurriculumReferenceRecord[];
  publishedAt: string | null;
  currentVersion: number;
}

export interface F19StudentEnrollmentRecord {
  studentId: string;
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  fullName: string;
  admissionNumber: string;
  classGrade: string;
  schoolLevel: F19SchoolLevel;
  dateOfBirth: string;
  ageYears: number;
  isVerifiedMinor: boolean;
  activeEnrolment: boolean;
  whatsappPhoneE164: string | null;
  whatsappConsentGranted: boolean;
  studentGroupIds: string[];
}

export interface F19GuardianLinkRecord {
  guardianId: string;
  tenantId: string;
  schoolId: string;
  studentId: string;
  guardianUserId: string;
  guardianName: string;
  relationship: string;
  relationshipVerified: boolean;
  accountActive: boolean;
  canViewAcademics: boolean;
  whatsappPhoneE164: string | null;
  whatsappConsentGranted: boolean;
}

export interface F19RecipientRecord {
  recipientRecordId: string;
  assignmentId: string;
  publicationId: string;
  tenantId: string;
  schoolId: string;
  studentId: string;
  studentName: string;
  classGrade: string;
  schoolLevel: F19SchoolLevel;
  targetingMode: 'entire_class' | 'selected_students' | 'student_group' | 'individual_student';
  status: F19SubmissionStatus;
  portalAvailableAt: string;
  submittedAt: string | null;
  gradedAt: string | null;
  releasedAt: string | null;
}

export interface F19PublicationRecord {
  publicationId: string;
  assignmentId: string;
  assignmentVersion: number;
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  publishedByTeacherId: string;
  targetingMode: 'entire_class' | 'selected_students' | 'student_group' | 'individual_student';
  recipientCount: number;
  publishedAt: string;
  portalAvailable: boolean;
  whatsappDispatchAttempted: boolean;
  whatsappQueuedCount: number;
  whatsappFailedCount: number;
}

export interface F19SubmissionAttachmentRecord {
  attachmentId: string;
  submissionId: string;
  tenantId: string;
  schoolId: string;
  fileName: string;
  mimeType: string;
  byteLength: number;
  storageObjectKey: string;
  checksumSha256: string;
  malwareScanStatus: 'clean' | 'pending_scan';
  uploadedByStudentId: string;
  uploadedAt: string;
}

export interface F19SubmissionRecord {
  submissionId: string;
  assignmentId: string;
  assignmentVersion: number;
  tenantId: string;
  schoolId: string;
  studentId: string;
  studentName: string;
  attemptNumber: number;
  textResponse: string;
  questionAnswers: Array<{
    questionId: string;
    answerText: string;
  }>;
  attachments: F19SubmissionAttachmentRecord[];
  status: F19SubmissionStatus;
  isLate: boolean;
  submittedAt: string;
  immutableHash: string;
}

export interface F19AssessmentRecord {
  assessmentId: string;
  submissionId: string;
  assignmentId: string;
  tenantId: string;
  schoolId: string;
  studentId: string;
  objectiveAutoScore: number;
  subjectiveScore: number;
  totalScore: number;
  maxMarks: number;
  percentage: number;
  aiDraftSuggestedScore: number | null;
  aiDraftFeedback: string | null;
  aiDraftPendingTeacherApproval: boolean;
  teacherApproved: boolean;
  approvedByTeacherId: string | null;
  approvedAt: string | null;
  teacherComments: string;
  corrections: string[];
  resubmissionRequested: boolean;
  resubmissionInstructions: string | null;
  resultsReleasedToStudent: boolean;
  releasedAt: string | null;
  updatedAt: string;
}

export interface F19DeliveryOutboxRecord {
  outboxId: string;
  idempotencyKey: string;
  tenantId: string;
  schoolId: string;
  assignmentId: string;
  publicationId: string;
  recipientKind: 'student' | 'primary_parent_guardian';
  recipientId: string;
  studentId: string;
  channel: 'whatsapp_cmag';
  destinationPhoneE164: string;
  templateKey: string;
  messageBody: string;
  securePortalLink: string;
  status: 'queued' | 'delivered' | 'failed' | 'retrying' | 'suppressed_policy';
  attempts: number;
  cmagMessageId: string | null;
  lastError: string | null;
  acknowledgedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface F19ParentAssignmentView {
  studentId: string;
  studentName: string;
  classGrade: string;
  assignmentId: string;
  title: string;
  subject: string;
  topic: string;
  assignmentType: F19AssignmentType;
  isPreparatoryActivity: boolean;
  instructions: string;
  submissionDeadline: string;
  submissionStatus: F19SubmissionStatus;
  isOverdue: boolean;
  teacherFeedback: string | null;
  releasedScore: { totalScore: number; maxMarks: number; percentage: number } | null;
}

export interface F19AnalyticsSummary {
  tenantId: string;
  schoolId: string;
  assignmentsGeneratedTotal: number;
  assignmentsGeneratedWithVertexAi: number;
  assignmentsPublished: number;
  totalRecipients: number;
  portalAvailabilityRatePercent: number;
  whatsappAttempted: number;
  whatsappDelivered: number;
  whatsappSuccessRatePercent: number;
  submissionsReceived: number;
  submissionRatePercent: number;
  outstandingAssignments: number;
  lateSubmissions: number;
  assessmentsCompleted: number;
  averageScorePercent: number;
  learningGapsByTopic: Array<{
    subject: string;
    topic: string;
    averageScorePercent: number;
    requiresReinforcement: boolean;
  }>;
  pedagogicalModeBreakdown: Record<F19PedagogicalMode, number>;
}

export interface F19SchoolProvisioningRecord {
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  featureCode: typeof F19_FEATURE_CODE;
  featureId: typeof F19_FEATURE_ID;
  deploymentScope: 'school_instance_only';
  teachersSuiteProhibited: true;
  status: 'entitled' | 'active' | 'suspended' | 'deactivated';
  vertexAiEnabled: boolean;
  cmagWhatsappEnabled: boolean;
  primaryParentNotificationsEnabled: boolean;
  maxAttachmentBytes: number;
  provisionedBy: string;
  provisionedAt: string;
  updatedAt: string;
}

export interface F19AuditLogRecord {
  auditId: string;
  timestamp: string;
  tenantId: string;
  schoolId: string;
  actorId: string;
  actorRole: 'teacher' | 'student' | 'parent' | 'school_admin' | 'platform_admin' | 'system';
  action: string;
  entityType: string;
  entityId: string;
  outcome: 'allowed' | 'denied';
  reasonCode: string;
  details: string;
}
