/**
 * Canonical Shared Contracts for the Curriculum Server Unified Teacher's Suite Ecosystem:
 *  - CSUID: Universal portable human identity across all Curriculum Server products
 *  - F0: Exclusive Teacher Identity, Authentication & Owner-Only Access Control
 *  - Personal & School Lesson Notes provenance separation
 *  - F16: Curriculum-grounded Teacher Lecture Notes
 *  - F17: Classroom-ready Teaching Guide
 *  - F18: Authorized Student Lecture Notes publication & distribution (Curriculum Flow)
 *  - Integrated Teacher's Suite independent PWA & Control Plane billing/entitlements
 */

import type {
  ContentValidationTier,
  CurriculumLanguageAvailabilityStatus,
  LanguageCode,
  MultilingualOperation,
  WritingDirection
} from './multilingualCurriculum';

export type ContentProvenanceOrigin = 'independent_personal' | 'school_instance';

export type TeacherSuiteBillingCycle = 'term_4_months' | 'academic_session_12_months';

export type TeacherSuiteSubscriptionStatus =
  | 'pending_payment'
  | 'active'
  | 'grace_period'
  | 'expired_read_only'
  | 'suspended'
  | 'cancelled';

export type TeacherSuiteAccountStatus = 'active' | 'suspended' | 'locked';

export type TrcnVerificationStatus = 'unverified' | 'pending_review' | 'verified' | 'rejected' | 'expired';

export type F16LectureNoteStatus = 'draft' | 'in_review' | 'approved' | 'archived';

export type F17TeachingGuideStatus = 'draft' | 'reviewed' | 'approved' | 'archived';

export type F18PublicationStatus = 'published' | 'withdrawn' | 'superseded';

export interface CsuidIdentityRecord {
  csuid: string;
  email: string;
  fullName: string;
  phoneNumber: string | null;
  status: TeacherSuiteAccountStatus;
  mfaEnabled: boolean;
  emailVerified?: boolean;
  emailVerifiedAt?: string | null;
  emailVerificationMethod?: 'email_otp' | 'google_oidc' | 'verified_idp' | null;
  createdAt: string;
  updatedAt: string;
}

export type TrcnVerificationRoute =
  | 'interim_manual_register'
  | 'official_trcn_public_api'
  | 'official_trcn_partner_api';

export interface TeacherTrcnVerificationRecord {
  id: string;
  csuid: string;
  trcnRegistrationNumber: string;
  qualification: string;
  issuingState: string | null;
  status: TrcnVerificationStatus;
  verifiedAt: string | null;
  verifiedBy: string | null;
  notes: string | null;
  /** Optional authoritative dual-route metadata populated by TrcnAuthoritativeVerificationService. */
  verificationRoute?: TrcnVerificationRoute;
  automatedRegulatorApiVerified?: boolean;
  interimVerificationCompleted?: boolean;
  partnerAttestationSigned?: boolean;
  licenceExpiresAt?: string | null;
  correlationId?: string | null;
  evidenceSha256?: string | null;
  reverificationRequired?: boolean;
  temporarilyUnavailable?: boolean;
  submittedAt?: string | null;
  updatedAt?: string | null;
  /** Explicit invariant: TRCN proves professional status ONLY, never authenticates or grants workspace access. */
  grantsAuthentication: false;
  grantsWorkspaceAccess: false;
}

export interface TeacherSchoolAffiliationRecord {
  id: string;
  csuid: string;
  tenantId: string;
  schoolId: string;
  schoolName: string;
  applicationInstanceId: string;
  roleInSchool: string;
  status: 'active' | 'revoked';
  linkedAt: string;
  revokedAt: string | null;
  /** School membership NEVER grants personal Teacher's Suite access or transfers personal content ownership. */
  grantsPersonalSuiteAccess: false;
}

export interface TeacherSuiteWorkspaceRecord {
  workspaceId: string;
  ownerCsuid: string;
  displayName: string;
  status: TeacherSuiteAccountStatus;
  primarySubjects: string[];
  preferredClasses: string[];
  curriculumAuthority: string;
  createdAt: string;
  updatedAt: string;
  suspendedAt: string | null;
  suspensionReason: string | null;
}

export interface TeacherSuiteSessionRecord {
  sessionId: string;
  csuid: string;
  workspaceId: string;
  deviceLabel: string;
  deviceFingerprintHash: string;
  ipAddress: string | null;
  userAgent: string | null;
  issuedAt: string;
  expiresAt: string;
  lastSeenAt: string;
  revokedAt: string | null;
  revocationReason: string | null;
}

export interface TeacherSuitePriceBookPlan {
  planCode: 'TEACHERS_SUITE_TERM' | 'TEACHERS_SUITE_ACADEMIC_SESSION';
  billingCycle: TeacherSuiteBillingCycle;
  displayName: string;
  durationMonths: 4 | 12;
  termsCovered: 1 | 3;
  currency: 'NGN';
  amountNgn: number;
  gracePeriodDays: number;
  monthlyAiGenerationQuota: number;
  monthlyAiTokenCap: number;
  priceSource: 'control_plane_price_book';
  editableInControlPlane: true;
  updatedAt: string;
}

export interface TeacherSuiteSubscriptionRecord {
  subscriptionId: string;
  ownerCsuid: string;
  workspaceId: string;
  planCode: 'TEACHERS_SUITE_TERM' | 'TEACHERS_SUITE_ACADEMIC_SESSION';
  billingCycle: TeacherSuiteBillingCycle;
  currency: 'NGN';
  amountPaidNgn: number;
  paymentReference: string;
  paymentVerified: boolean;
  status: TeacherSuiteSubscriptionStatus;
  startsAt: string;
  endsAt: string;
  gracePeriodDays: number;
  graceEndsAt: string;
  monthlyAiGenerationLimit: number;
  monthlyAiGenerationsUsed: number;
  monthlyAiTokenLimit: number;
  monthlyAiTokensUsed: number;
  createdAt: string;
  updatedAt: string;
}

export interface TeacherSuiteEntitlementSnapshot {
  csuid: string;
  workspaceId: string;
  subscriptionId: string | null;
  status: TeacherSuiteSubscriptionStatus | 'none';
  canEnterWorkspace: boolean;
  canGenerateAiContent: boolean;
  canCreateOrEditDocuments: boolean;
  canReadOwnDocuments: boolean;
  canPublishF18: boolean;
  readOnlyExpiredMode: boolean;
  graceRemainingDays: number;
  remainingMonthlyAiGenerations: number;
  remainingMonthlyAiTokens: number;
  effectivePermissions: string[];
  reason: string;
}

export interface CurriculumAuthorityCitation {
  precedenceRank: 1 | 2 | 3 | 4 | 5 | 6;
  sourceType:
    | 'official_curriculum_requirement'
    | 'official_learning_objective'
    | 'approved_textbook_section'
    | 'teacher_approved_lesson_note'
    | 'teacher_prepared_lecture_note'
    | 'teacher_contextual_preference';
  sourceId: string;
  title: string;
  authority: string;
  referenceCode?: string;
}

export interface CurriculumRetrievalFilter {
  country?: string;
  educationAuthority?: string;
  curriculum?: string;
  academicLevel?: string;
  classGrade: string;
  subject: string;
  term?: string;
  topic: string;
  subtopic?: string;
  subjectLanguage?: LanguageCode;
  outputLanguage?: LanguageCode;
  inputLanguage?: LanguageCode;
  operation?: MultilingualOperation;
}

export interface CurriculumGroundedContext {
  resolved: boolean;
  missingSources: string[];
  conflictsDetected: string[];
  country: string;
  educationAuthority: string;
  curriculum: string;
  curriculumVersion?: string;
  academicLevel: string;
  classGrade: string;
  term?: string | null;
  subject: string;
  topic: string;
  subtopic: string | null;
  subjectLanguage?: LanguageCode;
  outputLanguage?: LanguageCode;
  writingDirection?: WritingDirection;
  curriculumAvailabilityStatus?: CurriculumLanguageAvailabilityStatus;
  sourceApprovalStatus?: 'approved_published' | 'unverified_local_corpus' | 'missing';
  originalCurriculumDocument?: {
    sourceId: string;
    code: string;
    title: string;
    officialSourceUrl?: string;
    isCombinedLanguageRecord?: boolean;
  } | null;
  supplementalContentAllowed?: boolean;
  supplementalContentLabel?: string | null;
  learningObjectives: string[];
  competencies: string[];
  textbookReferences: Array<{
    textbookId: string;
    title: string;
    chapterOrSection: string;
    summary: string;
  }>;
  citations: CurriculumAuthorityCitation[];
}

export interface TeacherPersonalLessonNoteRecord {
  id: string;
  ownerCsuid: string;
  workspaceId: string;
  provenance: ContentProvenanceOrigin;
  schoolTenantId: string | null;
  schoolId: string | null;
  subject: string;
  classGrade: string;
  topic: string;
  subtopic: string | null;
  title: string;
  learningObjectives: string[];
  contentMarkdown: string;
  languageCode?: LanguageCode;
  writingDirection?: WritingDirection;
  validationTier?: ContentValidationTier;
  status: 'draft' | 'approved';
  currentVersion: number;
  createdAt: string;
  updatedAt: string;
}

export interface F16LectureNoteSections {
  overview: string;
  curriculumRequirements: string[];
  learningObjectives: string[];
  keyConceptsAndExplanations: Array<{
    heading: string;
    explanation: string;
    workedExamples: string[];
  }>;
  classroomActivities: string[];
  guidedExercises: Array<{
    prompt: string;
    solutionHint: string;
  }>;
  assessmentQuestions: Array<{
    question: string;
    expectedAnswer: string;
    bloomLevel: string;
  }>;
  summaryTakeaways: string[];
}

export interface F16LectureNoteVersionRecord {
  versionNumber: number;
  title: string;
  sections: F16LectureNoteSections;
  authoringMode: 'teacher_authored' | 'ai_assisted_teacher_edited' | 'ai_generated_pending_review';
  curriculumAlignmentScore: number;
  alignmentWarnings: string[];
  citations: CurriculumAuthorityCitation[];
  aiGatewayRequestId: string | null;
  changeSummary: string;
  editedByCsuid: string;
  createdAt: string;
}

export interface F16LectureNoteRecord {
  id: string;
  ownerCsuid: string;
  workspaceId: string;
  provenance: ContentProvenanceOrigin;
  schoolTenantId: string | null;
  sourceLessonNoteId: string | null;
  country: string;
  educationAuthority: string;
  curriculum: string;
  academicLevel: string;
  classGrade: string;
  subject: string;
  topic: string;
  subtopic: string | null;
  languageCode?: LanguageCode;
  subjectLanguage?: LanguageCode;
  writingDirection?: WritingDirection;
  validationTier?: ContentValidationTier;
  title: string;
  sections: F16LectureNoteSections;
  citations: CurriculumAuthorityCitation[];
  alignmentWarnings: string[];
  status: F16LectureNoteStatus;
  publishableToF18: boolean;
  currentVersion: number;
  versions: F16LectureNoteVersionRecord[];
  approvedAt: string | null;
  approvedByCsuid: string | null;
  aiGatewayRequestId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface F17TeachingGuideSections {
  lessonIntroduction: string;
  learningObjectives: string[];
  priorKnowledgeCheck: string[];
  teachingSequence: Array<{
    stage: string;
    durationMinutes: number;
    teacherExplanation: string;
    instructionalMethod: string;
    studentParticipation: string;
  }>;
  classroomActivities: string[];
  teachingResources: string[];
  workedExamplesAndDemonstrations: string[];
  formativeAssessmentChecks: string[];
  differentiatedInstruction: {
    supportForStrugglingLearners: string[];
    extensionForAdvancedLearners: string[];
  };
  commonMisconceptionsAndCorrections: Array<{
    misconception: string;
    correctiveGuidance: string;
  }>;
  lessonConclusion: string;
  homeworkAssignment: string[];
  learningOutcomeEvaluation: string[];
}

export interface F17TeachingGuideVersionRecord {
  versionNumber: number;
  title: string;
  sections: F17TeachingGuideSections;
  authoringMode: 'teacher_authored' | 'ai_assisted_teacher_edited' | 'ai_generated_pending_review';
  consistencyWarnings: string[];
  citations: CurriculumAuthorityCitation[];
  aiGatewayRequestId: string | null;
  changeSummary: string;
  editedByCsuid: string;
  createdAt: string;
}

export interface F17TeachingGuideRecord {
  id: string;
  ownerCsuid: string;
  workspaceId: string;
  provenance: ContentProvenanceOrigin;
  sourceLessonNoteId: string | null;
  sourceLectureNoteId: string | null;
  classGrade: string;
  subject: string;
  topic: string;
  subtopic: string | null;
  languageCode?: LanguageCode;
  writingDirection?: WritingDirection;
  validationTier?: ContentValidationTier;
  title: string;
  durationMinutes: number;
  sections: F17TeachingGuideSections;
  citations: CurriculumAuthorityCitation[];
  consistencyWarnings: string[];
  status: F17TeachingGuideStatus;
  currentVersion: number;
  versions: F17TeachingGuideVersionRecord[];
  approvedAt: string | null;
  approvedByCsuid: string | null;
  aiGatewayRequestId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface F18StudentPublicationRecord {
  publicationId: string;
  lectureNoteId: string;
  lectureNoteVersion: number;
  publicationVersion: number;
  sourceContentType?: 'lesson_note' | 'f16_lecture_note';
  ownerCsuid: string;
  sourceProvenance: ContentProvenanceOrigin;
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  academicSession: string;
  term: string;
  classGrade: string;
  classId?: string | null;
  subject: string;
  subjectId?: string | null;
  topic: string;
  title: string;
  approvedSnapshot: F16LectureNoteSections;
  citations: CurriculumAuthorityCitation[];
  schoolAuthorizationReference: string;
  authorizedRecipientScope?: 'class' | 'subject' | 'selected_students';
  authorizedStudentIds?: string[];
  expiresAt?: string | null;
  status: F18PublicationStatus;
  publishedAt: string;
  publishedByCsuid: string;
  withdrawnAt: string | null;
  withdrawnReason: string | null;
  documentId: string;
}

export interface F18WhatsAppDistributionRecord {
  distributionId: string;
  publicationId: string;
  publicationVersion?: number;
  tenantId: string;
  schoolId: string;
  classGrade: string;
  recipientCount: number;
  eligibleCount?: number;
  ineligibleCount?: number;
  dispatchedByCsuid: string;
  channel: 'whatsapp_cmag';
  deliveryFormat?: 'whatsapp_formatted' | 'pdf_lesson_note' | 'secure_learning_link' | 'multimedia_bundle';
  status: 'queued' | 'dispatched' | 'partially_failed' | 'failed' | 'revoked' | 'cancelled';
  cmagMessageIds: string[];
  signedAccessSummary: string;
  scheduledFor?: string | null;
  createdAt: string;
}

export interface TeacherSuiteDocumentRecord {
  documentId: string;
  ownerCsuid: string;
  workspaceId: string;
  provenance: ContentProvenanceOrigin;
  documentType: 'lesson_note' | 'f16_lecture_note' | 'f17_teaching_guide' | 'f18_published_snapshot';
  sourceEntityId: string;
  sourceVersion: number;
  title: string;
  subject: string;
  classGrade: string;
  topic: string;
  languageCode?: LanguageCode;
  writingDirection?: WritingDirection;
  mimeType: 'application/pdf' | 'text/markdown' | 'text/html';
  storageObjectKey: string;
  checksumSha256: string;
  byteLength: number;
  createdAt: string;
}

export interface TeacherSuiteOwnershipTransferRecord {
  transferId: string;
  workspaceId: string;
  fromCsuid: string;
  toCsuid: string;
  reason: string;
  approvalReference: string;
  approvedBy: string;
  status: 'completed' | 'denied';
  createdAt: string;
}

export interface TeacherSuiteSecurityAuditEvent {
  eventId: string;
  timestamp: string;
  eventType:
    | 'csuid_registered'
    | 'trcn_verified'
    | 'login_success'
    | 'login_failed'
    | 'session_revoked'
    | 'f0_owner_access_granted'
    | 'f0_owner_access_denied'
    | 'f0_cross_owner_attempt_blocked'
    | 'f0_identifier_tampering_blocked'
    | 'f0_subscription_expired_read_only'
    | 'f0_ownership_transfer_denied'
    | 'f0_ownership_transfer_completed'
    | 'school_affiliation_linked'
    | 'school_affiliation_revoked'
    | 'f16_generated'
    | 'f16_approved'
    | 'f17_generated'
    | 'f18_published'
    | 'f18_withdrawn'
    | 'f18_student_accessed'
    | 'f18_student_access_denied'
    | 'f18_whatsapp_distributed'
    | 'document_exported';
  actorCsuid: string | null;
  targetWorkspaceId: string | null;
  targetTenantId: string | null;
  outcome: 'allowed' | 'denied';
  reasonCode: string;
  details: string;
}
