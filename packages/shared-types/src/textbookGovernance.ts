export type TextbookPolicyScopeLevel = 'global' | 'class_level' | 'subject_class';

export type TextbookPolicyVersionStatus = 'draft' | 'active' | 'superseded' | 'deactivated';

export type TextbookPolicyActivationEventType =
  | 'activated'
  | 'deactivated'
  | 'rolled_back'
  | 'enabled'
  | 'disabled';

export type TextbookAcademicDepth =
  | 'foundational'
  | 'developing'
  | 'intermediate'
  | 'upper_secondary'
  | 'exam_mastery';

export type TextbookContentComplexity =
  | 'concrete_visual'
  | 'guided_conceptual'
  | 'structured_analytical'
  | 'abstract_rigorous';

export type TextbookIllustrationValidationStatus =
  | 'pending_validation'
  | 'verified'
  | 'contradiction_detected'
  | 'rejected';

export type TextbookQaDecision =
  | 'reject'
  | 'correction_required'
  | 'eligible_for_academic_review'
  | 'eligible_for_review_and_approval';

export interface MandatoryGlobalSafeguards {
  enforceAcademicAccuracy: true;
  enforceCurriculumGrounding: true;
  enforceVisualVerbalConsistency: true;
  forbidFabricatedCurriculum: true;
  mandatoryIndependentValidation: true;
  humanAcademicApprovalRequired: true;
  forbidOfficialNerdcApprovalClaim: true;
  minimumApprovalScoreFloor: number; // default 90
  minimumCorrectionScoreFloor: number; // default 80
}

export interface TextbookQaDimensionWeights {
  nerdcCurriculumAlignment: number; // default 25
  academicAccuracy: number; // default 20
  classLevelAppropriateness: number; // default 15
  contentCompleteness: number; // default 15
  graphicalVerbalConsistency: number; // default 10
  pedagogicalQuality: number; // default 10
  assessmentAlignment: number; // default 5
}

export interface TextbookIllustrationPolicyRules {
  enabled: boolean;
  requiredVisualTypes: string[];
  minIllustrationsPerChapter: number;
  maxIllustrationsPerChapter: number;
  requireLabelledDiagrams: boolean;
  requireCaptionAndVerbalExplanation: boolean;
  requireValuesUnitsSymbolsAgreement: boolean;
  requireAccessibilityDescription: boolean;
  requireMultimodalVerification: boolean;
  styleGuidelines: string;
}

export interface TextbookVerbalExplanationRules {
  vocabularyLevel: string;
  maxAverageSentenceWords: number;
  readingAgeRange: string;
  progressiveTechnicalTerminology: boolean;
  requireClearDefinitions: boolean;
  requireNigerianContextualExamples: boolean;
  avoidExcessiveAbstraction: boolean;
  expectedPriorKnowledge: string;
  toneAndRegister: string;
}

export interface TextbookPedagogicalPolicyRules {
  requiredLearningSequence: string[];
  requiredSectionsPerChapter: string[];
  minWorkedExamplesPerSection: number;
  requireStepByStepSolutions: boolean;
  minPracticalActivitiesPerChapter: number;
  requireChapterSummary: boolean;
  requireKeyVocabularyGlossary: boolean;
  requireCommonMisconceptions: boolean;
}

export interface TextbookAssessmentPolicyRules {
  requiredQuestionTypes: Array<
    'multiple_choice' | 'short_answer' | 'structured' | 'calculation' | 'practical' | 'essay'
  >;
  minQuestionsPerChapter: number;
  requireAnswerKeys: boolean;
  requireMarkingGuides: boolean;
  requireObjectiveTraceability: boolean;
  assessmentComplexity: string;
}

export interface TextbookCompletenessPolicyRules {
  minSectionsPerChapter: number;
  minWordsPerSection: number;
  requireFullCurriculumObjectiveCoverage: boolean;
  minObjectiveCoveragePercent: number;
  requireAuthoritativeCitations: boolean;
}

export interface TextbookPolicyRulesPayload {
  academicDepth?: TextbookAcademicDepth;
  contentComplexity?: TextbookContentComplexity;
  educationalContextGuidance?: string;
  chapterStructureGuidance?: string;
  verbalRules?: Partial<TextbookVerbalExplanationRules>;
  pedagogicalRules?: Partial<TextbookPedagogicalPolicyRules>;
  illustrationRules?: Partial<TextbookIllustrationPolicyRules>;
  assessmentRules?: Partial<TextbookAssessmentPolicyRules>;
  completenessRules?: Partial<TextbookCompletenessPolicyRules>;
  qaWeights?: Partial<TextbookQaDimensionWeights>;
  qaThresholds?: {
    rejectBelow?: number;
    correctionBelow?: number;
    reviewEligibleMin?: number;
    approvalRecommendedMin?: number;
  };
  customAcademicDirectives?: string[];
  // Global safeguard overrides submitted by callers are always validated & clamped
  globalSafeguards?: Partial<MandatoryGlobalSafeguards>;
}

export interface TextbookGenerationPolicyRecord {
  id: string;
  scopeLevel: TextbookPolicyScopeLevel;
  educationLevelId: string | null;
  educationLevelName?: string | null;
  classGradeId: string | null;
  classGradeName?: string | null;
  subjectId: string | null;
  subjectName?: string | null;
  curriculumVersionId: string | null;
  academicSession: string;
  policyCode: string;
  title: string;
  enabled: boolean;
  activeVersionId: string | null;
  currentVersionNumber: number;
  activeVersion?: TextbookPolicyVersionRecord | null;
  createdBy: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface TextbookPolicyVersionRecord {
  id: string;
  policyId: string;
  versionNumber: number;
  previousVersionId: string | null;
  status: TextbookPolicyVersionStatus;
  rules: TextbookPolicyRulesPayload;
  changedFields: string[];
  changeReason: string;
  createdBy: string;
  createdAt: string;
}

export interface TextbookPolicyActivationHistoryRecord {
  id: string;
  policyId: string;
  previousVersionId: string | null;
  newVersionId: string | null;
  eventType: TextbookPolicyActivationEventType;
  reason: string;
  actor: string;
  recordedAt: string;
}

export interface ResolvedEffectiveTextbookPolicy {
  resolutionChecksum: string;
  resolvedAt: string;
  educationLevelId: string;
  educationLevelName: string;
  classGradeId: string;
  classGradeName: string;
  subjectId: string;
  subjectName: string;
  curriculumVersionId: string;
  academicSession: string;
  sourcePolicies: {
    global: { policyId: string; policyCode: string; versionId: string; versionNumber: number };
    classLevel: { policyId: string; policyCode: string; versionId: string; versionNumber: number } | null;
    subjectClass: { policyId: string; policyCode: string; versionId: string; versionNumber: number } | null;
  };
  policyVersionIds: string[];
  safeguards: MandatoryGlobalSafeguards;
  academicDepth: TextbookAcademicDepth;
  contentComplexity: TextbookContentComplexity;
  educationalContextGuidance: string;
  chapterStructureGuidance: string;
  verbalRules: TextbookVerbalExplanationRules;
  pedagogicalRules: TextbookPedagogicalPolicyRules;
  illustrationRules: TextbookIllustrationPolicyRules;
  assessmentRules: TextbookAssessmentPolicyRules;
  completenessRules: TextbookCompletenessPolicyRules;
  qaWeights: TextbookQaDimensionWeights;
  qaThresholds: {
    rejectBelow: number;
    correctionBelow: number;
    reviewEligibleMin: number;
    approvalRecommendedMin: number;
  };
  customAcademicDirectives: string[];
  safeguardClampsApplied: string[];
}

export interface GovernedIllustrationMetadata {
  id: string;
  textbookId: string;
  chapterId: string | null;
  sectionId: string | null;
  topicId: string | null;
  learningObjectiveIds: string[];
  illustrationTitle: string;
  illustrationType: string;
  conceptDescription: string;
  visualGenerationSpec: Record<string, unknown>;
  requiredComponents: string[];
  requiredLabels: string[];
  caption: string;
  verbalExplanation: string;
  valuesUnitsSymbols: string[];
  accessibilityDescription: string;
  validationStatus: TextbookIllustrationValidationStatus;
  lessonConsistencyVerified: boolean;
  mediaAssetId: string | null;
  imageModel: string | null;
  visualVerificationReport: {
    checkedAt: string;
    method: 'deterministic' | 'multimodal_gemini' | 'combined';
    passed: boolean;
    contradictions: string[];
    missingLabels: string[];
    unmatchedComponents: string[];
    notes: string;
  } | null;
}

export interface QaDimensionScore {
  dimension:
    | 'nerdc_curriculum_alignment'
    | 'academic_accuracy'
    | 'class_level_appropriateness'
    | 'content_completeness'
    | 'graphical_verbal_consistency'
    | 'pedagogical_quality'
    | 'assessment_alignment';
  label: string;
  weightPercent: number;
  scorePercent: number;
  weightedContribution: number;
  notes: string[];
}

export interface QaCriticalFailure {
  code:
    | 'MISSING_MANDATORY_OBJECTIVES'
    | 'FABRICATED_CURRICULUM_REFERENCE'
    | 'MATERIALLY_INCORRECT_EXPLANATION'
    | 'INCORRECT_MATHEMATICAL_ANSWER'
    | 'MISLEADING_OR_CONTRADICTORY_ILLUSTRATION'
    | 'INVALID_ANSWER_KEY'
    | 'MISSING_MANDATORY_SECTIONS'
    | 'FABRICATED_NERDC_APPROVAL_CLAIM';
  message: string;
  chapterId?: string;
  sectionId?: string;
  illustrationId?: string;
  remediationTarget: 'chapter' | 'section' | 'illustration' | 'textbook';
}

export type TextbookQaEvaluationMode = 'chapter' | 'whole_textbook';

export interface IndependentTextbookQaReport {
  id?: string;
  textbookId: string;
  curriculumVersionId: string;
  policyResolutionChecksum: string;
  evaluationMode?: TextbookQaEvaluationMode;
  targetChapterId?: string | null;
  weightedScore: number;
  qaDecision: TextbookQaDecision;
  overallPassed: boolean;
  requiresHumanApproval: true;
  dimensionScores: QaDimensionScore[];
  criticalFailures: QaCriticalFailure[];
  findings: Array<{
    code: string;
    severity: 'error' | 'warning';
    category: string;
    message: string;
    chapterId?: string;
    sectionId?: string;
  }>;
  curriculumCoverage: {
    totalApplicableObjectives: number;
    objectivesCovered: number;
    objectivesPartiallyCovered: number;
    objectivesNotCovered: number;
    coveragePercentage: number;
    associatedChapterIds: string[];
    associatedIllustrationIds: string[];
    associatedAssessmentCount: number;
  };
  validatedBy: string;
  validatedAt: string;
}

export interface TextbookGovernanceMatrixRow {
  educationLevelId: string;
  educationLevelCode: string;
  educationLevelName: string;
  classGradeId: string;
  classGradeCode: string;
  classGradeName: string;
  subjectId: string;
  subjectCode: string;
  subjectName: string;
  curriculumVersionId: string;
  curriculumVersionTag: string;
  curriculumVersionTitle: string;
  topicCount: number;
  objectiveCount: number;
  subjectClassPolicy: TextbookGenerationPolicyRecord | null;
  classLevelPolicy: TextbookGenerationPolicyRecord | null;
  effectiveEnabled: boolean;
  effectiveStatus: 'configured' | 'inherited' | 'disabled' | 'unconfigured';
  latestTextbookId: string | null;
  latestTextbookStatus: string | null;
  latestQaScore: number | null;
}

export interface TextbookGovernanceDashboardMetrics {
  totalConfiguredSubjects: number;
  totalConfiguredClasses: number;
  activeGenerationPolicies: number;
  disabledGenerationPolicies: number;
  textbooksGenerated: number;
  textbooksAwaitingValidation: number;
  textbooksRequiringCorrection: number;
  textbooksAwaitingApproval: number;
  publishedTextbooks: number;
  failedGenerationJobs: number;
  testGenerationsCount: number;
  curriculumDriftFlaggedCount: number;
}

export interface UpsertTextbookPolicyRequest {
  scopeLevel: TextbookPolicyScopeLevel;
  educationLevelId?: string | null;
  classGradeId?: string | null;
  subjectId?: string | null;
  curriculumVersionId?: string | null;
  academicSession?: string;
  policyCode?: string;
  title: string;
  enabled?: boolean;
  activateImmediately?: boolean;
  changeReason: string;
  rules: TextbookPolicyRulesPayload;
}
