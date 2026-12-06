import crypto from 'node:crypto';
import type {
  AssessmentExamBodyStandard,
  AssessmentGenerationJobDto,
  AssessmentUniquenessTier,
  ConfidentialMarkingSchemeEntryDto,
  GeneratedAssessmentQuestionDto,
  GenerateSchoolAssessmentRequest,
  GenerateSchoolQuestionsRequest,
  GenerateVariableQuestionsRequest,
  PrintableExamDocumentDto,
  PrintableExamSectionDto,
  PublishedExamSnapshotDto,
  SchoolAiUsageSummaryDto,
  SchoolAssessmentCategory,
  SchoolAssessmentQuestionType,
  SchoolExamConfigurationDto,
  StudentSafeSnapshotQuestionDto,
  TextbookGroundingReference
} from '../../packages/shared-types/src/assessmentGeneration';
import {
  SchoolAssessmentError,
  type QuestionFingerprint,
  type TextbookGroundingPackage,
  type ValidatedQuestionCandidate,
  type VerifiedAssessmentActor
} from './assessmentTypes';
import type { TextbookGroundingProvider } from './centralTextbookRetrievalAdapter';
import type { GeminiAssessmentClient } from './geminiAssessmentClient';
import type { SchoolAssessmentRepositoryContract } from './assessmentRepository';
import { validateGeneratedQuestionCandidate } from './questionValidator';
import {
  evaluateAssessmentCompositionUniqueness,
  evaluateQuestionUniqueness
} from './uniquenessEngine';
import {
  evaluateQuestionsEligibilityForExam,
  type QuestionEligibilityCandidate
} from '../questionBank/questionEligibility';

export interface QuestionGenerationOutcome {
  job: AssessmentGenerationJobDto;
  questions: GeneratedAssessmentQuestionDto[];
  textbookGrounding: {
    textbookId: string;
    textbookTitle: string;
    textbookVersion: string;
    curriculumVersionId: string;
    chaptersUsed: Array<{ chapterId: string; title: string }>;
  };
  uniquenessReport: {
    tier: AssessmentUniquenessTier;
    duplicateRejections: number;
    validationRejections: number;
    attemptsUsed: number;
  };
}

export interface SchoolAssessmentGenerationOutcome {
  job: AssessmentGenerationJobDto;
  exam: SchoolExamConfigurationDto;
  questions: GeneratedAssessmentQuestionDto[];
  markingScheme: ConfidentialMarkingSchemeEntryDto[];
  textbookGrounding: {
    textbookId: string;
    textbookTitle: string;
    textbookVersion: string;
    curriculumVersionId: string;
    chaptersUsed: Array<{ chapterId: string; title: string }>;
  };
  uniquenessReport: {
    tier: AssessmentUniquenessTier;
    duplicateRejections: number;
    validationRejections: number;
    attemptsUsed: number;
    compositionQuestionOverlap: number;
    compositionSkeletonOverlap: number;
    compositionCentroidCosine: number;
  };
}

function tierForCategory(category: SchoolAssessmentCategory): AssessmentUniquenessTier {
  switch (category) {
    case 'end_of_term_exam':
    case 'mid_term_exam':
    case 'mock_exam':
    case 'theory_paper':
    case 'objective_paper':
    case 'practical_assessment':
      return 'high_stakes_exam';
    case 'continuous_assessment':
      return 'continuous_assessment';
    case 'classroom_test':
    default:
      return 'classroom_test';
  }
}

function estimateCostUsd(modelId: string, promptTokens: number, candidatesTokens: number): number | null {
  if (promptTokens === 0 && candidatesTokens === 0) return null;
  // Conservative server-side metering estimate per 1M tokens (informational attribution only)
  const isLite = /lite|fast/i.test(modelId);
  const inputRatePer1M = isLite ? 0.1 : 0.3;
  const outputRatePer1M = isLite ? 0.4 : 2.5;
  const usd = (promptTokens / 1_000_000) * inputRatePer1M + (candidatesTokens / 1_000_000) * outputRatePer1M;
  return Number(usd.toFixed(6));
}

function defaultMarksForType(qType: SchoolAssessmentQuestionType): number {
  switch (qType) {
    case 'objective':
      return 2;
    case 'short_answer':
      return 3;
    case 'calculation':
    case 'application':
    case 'diagram':
      return 5;
    case 'theory':
    case 'practical':
      return 10;
    case 'essay':
      return 15;
    default:
      return 2;
  }
}

export class SchoolAssessmentGenerationService {
  constructor(
    private readonly repository: SchoolAssessmentRepositoryContract,
    private readonly textbookProvider: TextbookGroundingProvider,
    private readonly geminiClient: GeminiAssessmentClient,
    private readonly maxDuplicateRetries = 4
  ) {}

  private assertAuthorized(actor: VerifiedAssessmentActor, permission: string): void {
    if (!actor.permissions.has(permission)) {
      throw new SchoolAssessmentError(
        'FORBIDDEN',
        `Permission "${permission}" is required for this school assessment operation.`,
        403
      );
    }
  }

  private async runGroundedUniqueQuestionLoop(params: {
    actor: VerifiedAssessmentActor;
    job: AssessmentGenerationJobDto;
    grounding: TextbookGroundingPackage;
    specs: Array<{
      questionType: SchoolAssessmentQuestionType;
      count: number;
      marksPerQuestion: number;
      difficulty?: 'Easy' | 'Medium' | 'Hard' | 'Balanced';
      cognitiveDemand?: string;
    }>;
    tier: AssessmentUniquenessTier;
    assessmentCategory?: SchoolAssessmentCategory;
    examBodyStandard?: AssessmentExamBodyStandard;
    additionalTeacherGuidance?: string;
    isVariableBatch?: boolean;
    allowAuthorizedReuseCanonicalHashes?: ReadonlySet<string>;
    existingAssessmentCheck?: boolean;
  }): Promise<{
    accepted: ValidatedQuestionCandidate[];
    instructions: string[];
    geminiModel: string;
    lastPromptNonce: string;
    attemptsUsed: number;
    duplicateRejections: number;
    validationRejections: number;
    totalPromptTokens: number;
    totalCandidatesTokens: number;
    totalTokens: number;
    compositionReport?: {
      questionOverlapRatio: number;
      skeletonOverlapRatio: number;
      centroidCosine: number;
    };
  }> {
    const { actor, job, grounding, tier } = params;
    const totalNeeded = params.specs.reduce((sum, s) => sum + s.count, 0);
    if (totalNeeded <= 0 || totalNeeded > 60) {
      throw new SchoolAssessmentError(
        'VALIDATION_ERROR',
        `Requested question count (${totalNeeded}) must be between 1 and 60.`,
        400
      );
    }

    // Load anonymized fingerprints across all schools + this school (ZERO raw text of other schools)
    const existingFingerprints = await this.repository.fetchAnonymizedQuestionFingerprints(
      actor.tenant,
      grounding.subjectId,
      grounding.classGradeName
    );
    const existingAssessments = params.existingAssessmentCheck && params.assessmentCategory
      ? await this.repository.fetchAnonymizedAssessmentFingerprints(
          actor.tenant,
          grounding.subjectId,
          grounding.classGradeName,
          params.assessmentCategory
        )
      : [];

    // Track remaining quota per questionType
    const remainingByType = new Map<
      SchoolAssessmentQuestionType,
      {
        count: number;
        marksPerQuestion: number;
        difficulty?: 'Easy' | 'Medium' | 'Hard' | 'Balanced';
        cognitiveDemand?: string;
      }
    >();
    for (const s of params.specs) {
      const prev = remainingByType.get(s.questionType);
      remainingByType.set(s.questionType, {
        count: (prev?.count || 0) + s.count,
        marksPerQuestion: s.marksPerQuestion,
        difficulty: s.difficulty,
        cognitiveDemand: s.cognitiveDemand
      });
    }

    const accepted: ValidatedQuestionCandidate[] = [];
    const acceptedFingerprints: QuestionFingerprint[] = [];
    const collectedInstructions: string[] = [];
    const avoidanceDirectives: string[] = [];

    let duplicateRejections = 0;
    let validationRejections = 0;
    let totalPromptTokens = 0;
    let totalCandidatesTokens = 0;
    let totalTokens = 0;
    let geminiModel = this.geminiClient.getAuthStatus().defaultModel;
    let lastPromptNonce = crypto.randomBytes(8).toString('hex');
    let attemptsUsed = 0;
    let compositionReport:
      | { questionOverlapRatio: number; skeletonOverlapRatio: number; centroidCosine: number }
      | undefined;

    for (let attempt = 1; attempt <= this.maxDuplicateRetries; attempt += 1) {
      // Check if job was cancelled mid-flight
      const latestJob = await this.repository.getGenerationJob(
        actor.tenant,
        actor.applicationInstanceId,
        job.id
      );
      if (latestJob?.status === 'cancelled') {
        throw new SchoolAssessmentError('JOB_CANCELLED', 'Generation job was cancelled.', 409);
      }

      const activeSpecs = Array.from(remainingByType.entries())
        .filter(([, cfg]) => cfg.count > 0)
        .map(([questionType, cfg]) => ({
          questionType,
          count: cfg.count,
          marksPerQuestion: cfg.marksPerQuestion,
          difficulty: cfg.difficulty,
          cognitiveDemand: cfg.cognitiveDemand
        }));

      if (activeSpecs.length === 0) break;

      attemptsUsed = attempt;
      await this.repository.updateGenerationJob(actor.tenant, actor.applicationInstanceId, job.id, {
        status: 'running',
        attemptCount: attempt
      });

      const genResult = await this.geminiClient.generateGroundedQuestions({
        grounding,
        assessmentCategory: params.assessmentCategory,
        examBodyStandard: params.examBodyStandard,
        questionSpecs: activeSpecs,
        attemptNumber: attempt,
        avoidanceDirectives,
        additionalTeacherGuidance: params.additionalTeacherGuidance,
        isVariableBatch: params.isVariableBatch
      });

      geminiModel = genResult.metadata.modelId;
      lastPromptNonce = genResult.metadata.promptNonce;
      totalPromptTokens += genResult.metadata.promptTokens;
      totalCandidatesTokens += genResult.metadata.candidatesTokens;
      totalTokens += genResult.metadata.totalTokens;

      for (const instr of genResult.instructions) {
        if (!collectedInstructions.includes(instr)) {
          collectedInstructions.push(instr);
        }
      }

      // Record per-school AI token usage ledger
      await this.repository.recordAiUsage(actor.tenant, {
        schoolId: actor.schoolId,
        applicationInstanceId: actor.applicationInstanceId,
        jobId: job.id,
        operationKind: job.jobKind,
        geminiModel,
        promptTokens: genResult.metadata.promptTokens,
        candidatesTokens: genResult.metadata.candidatesTokens,
        totalTokens: genResult.metadata.totalTokens,
        estimatedCostUsd: estimateCostUsd(
          geminiModel,
          genResult.metadata.promptTokens,
          genResult.metadata.candidatesTokens
        ),
        actorUserId: actor.userId
      });

      await this.repository.updateGenerationJob(actor.tenant, actor.applicationInstanceId, job.id, {
        status: 'validating',
        geminiModel,
        promptTokens: totalPromptTokens,
        candidatesTokens: totalCandidatesTokens,
        totalTokens,
        estimatedCostUsd: estimateCostUsd(geminiModel, totalPromptTokens, totalCandidatesTokens)
      });

      let attemptAccepted = 0;
      let attemptDupRejected = 0;
      let attemptValRejected = 0;
      const attemptValidationNotes: string[] = [];

      for (const candidate of genResult.candidates) {
        const quota = remainingByType.get(candidate.questionType);
        if (!quota || quota.count <= 0) {
          continue;
        }

        const externalEmbedding = await this.geminiClient.embedQuestionStemIfConfigured(candidate.stem);
        const validation = validateGeneratedQuestionCandidate(candidate, grounding, externalEmbedding);
        if (!validation.valid || !validation.validated) {
          validationRejections += 1;
          attemptValRejected += 1;
          attemptValidationNotes.push(validation.errors[0] || 'Schema validation failure');
          continue;
        }

        await this.repository.updateGenerationJob(actor.tenant, actor.applicationInstanceId, job.id, {
          status: 'deduplicating'
        });

        const uniq = evaluateQuestionUniqueness({
          candidate: validation.validated.fingerprint,
          existingFingerprints,
          batchFingerprints: acceptedFingerprints,
          tier,
          allowAuthorizedReuseCanonicalHashes: params.allowAuthorizedReuseCanonicalHashes
        });

        if (!uniq.unique) {
          duplicateRejections += 1;
          attemptDupRejected += 1;
          // Privacy-preserving directive: NEVER cite another school's text or identity!
          avoidanceDirectives.push(
            `Attempt ${attempt}: A ${candidate.questionType} question for topic "${candidate.topicId}" was rejected (${uniq.reason}, similarity=${uniq.similarityScore}). Author a structurally distinct scenario, different problem context, and new numerical parameters.`
          );
          continue;
        }

        accepted.push(validation.validated);
        acceptedFingerprints.push(validation.validated.fingerprint);
        quota.count -= 1;
        attemptAccepted += 1;
      }

      await this.repository.recordGenerationHistory(actor.tenant, {
        schoolId: actor.schoolId,
        applicationInstanceId: actor.applicationInstanceId,
        jobId: job.id,
        attemptNumber: attempt,
        stage: attemptDupRejected > 0 ? 'uniqueness_verification' : 'schema_validation',
        outcome:
          accepted.length >= totalNeeded
            ? 'succeeded'
            : attemptDupRejected > 0
            ? 'rejected_duplicate'
            : attemptValRejected > 0
            ? 'rejected_validation'
            : 'retrying',
        geminiModel,
        promptNonce: lastPromptNonce,
        acceptedCount: attemptAccepted,
        rejectedDuplicateCount: attemptDupRejected,
        rejectedValidationCount: attemptValRejected,
        promptTokens: genResult.metadata.promptTokens,
        candidatesTokens: genResult.metadata.candidatesTokens,
        latencyMs: genResult.metadata.latencyMs,
        details: {
          validationNotes: attemptValidationNotes.slice(0, 5)
        }
      });

      await this.repository.updateGenerationJob(actor.tenant, actor.applicationInstanceId, job.id, {
        duplicateRejectionsCount: duplicateRejections,
        validationRejectionsCount: validationRejections
      });

      // If all questions accepted and this is a full assessment, verify whole-assessment composition uniqueness
      if (accepted.length >= totalNeeded && params.existingAssessmentCheck) {
        const compCheck = evaluateAssessmentCompositionUniqueness({
          questionFingerprints: acceptedFingerprints,
          existingAssessments,
          tier
        });
        compositionReport = {
          questionOverlapRatio: compCheck.questionOverlapRatio,
          skeletonOverlapRatio: compCheck.skeletonOverlapRatio,
          centroidCosine: compCheck.centroidCosine
        };

        if (!compCheck.unique) {
          duplicateRejections += 1;
          avoidanceDirectives.push(
            `Attempt ${attempt}: Overall paper composition overlapped an existing assessment (${compCheck.reason}). Replace the final question set with fresh scenarios and varied cognitive angles.`
          );
          // Drop the most recent half of questions and regenerate for fresh composition
          const dropCount = Math.max(1, Math.ceil(accepted.length / 2));
          for (let d = 0; d < dropCount; d += 1) {
            const removed = accepted.pop();
            acceptedFingerprints.pop();
            if (removed) {
              const q = remainingByType.get(removed.questionType);
              if (q) q.count += 1;
            }
          }
          continue;
        }
      }

      if (accepted.length >= totalNeeded) {
        break;
      }
    }

    if (accepted.length < totalNeeded) {
      throw new SchoolAssessmentError(
        'UNIQUENESS_EXHAUSTED',
        `Unable to produce ${totalNeeded} validated, cross-school unique questions within ${this.maxDuplicateRetries} generation attempts (accepted ${accepted.length}, duplicate rejections: ${duplicateRejections}, validation rejections: ${validationRejections}).`,
        409,
        {
          requestedCount: totalNeeded,
          acceptedCount: accepted.length,
          duplicateRejections,
          validationRejections,
          attemptsUsed
        }
      );
    }

    return {
      accepted,
      instructions: collectedInstructions,
      geminiModel,
      lastPromptNonce,
      attemptsUsed,
      duplicateRejections,
      validationRejections,
      totalPromptTokens,
      totalCandidatesTokens,
      totalTokens,
      compositionReport
    };
  }

  /**
   * Generates textbook-grounded, validated, cross-school unique questions into the school's own question bank.
   */
  async generateSchoolQuestions(
    actor: VerifiedAssessmentActor,
    request: GenerateSchoolQuestionsRequest,
    correlationId: string = crypto.randomUUID()
  ): Promise<QuestionGenerationOutcome> {
    this.assertAuthorized(actor, 'assessments.generate');

    const count = Math.floor(Number(request.count || 0));
    if (count < 1 || count > 30) {
      throw new SchoolAssessmentError('VALIDATION_ERROR', 'Question count must be between 1 and 30.', 400);
    }

    const topicIds = Array.from(
      new Set([
        ...(request.topicReferenceId ? [request.topicReferenceId] : []),
        ...(request.topicReferenceIds || [])
      ].map(s => s.trim()).filter(Boolean))
    );
    const tier: AssessmentUniquenessTier = request.assessmentTier || 'question_bank_practice';

    // 1. Idempotency check
    if (request.idempotencyKey) {
      const existing = await this.repository.findJobByIdempotencyKey(
        actor.tenant,
        actor.applicationInstanceId,
        request.idempotencyKey
      );
      if (existing && (existing.status === 'awaiting_review' || existing.status === 'completed')) {
        const questionIds = Array.isArray(existing.resultSummary?.questionIds)
          ? (existing.resultSummary.questionIds as string[])
          : [];
        const questions = await this.repository.getQuestionsByIds(
          actor.tenant,
          actor.applicationInstanceId,
          questionIds
        );
        return {
          job: existing,
          questions,
          textbookGrounding: (existing.resultSummary?.textbookGrounding as QuestionGenerationOutcome['textbookGrounding']) || {
            textbookId: existing.textbookSourceIds[0] || '',
            textbookTitle: '',
            textbookVersion: '',
            curriculumVersionId: existing.curriculumVersionId,
            chaptersUsed: []
          },
          uniquenessReport: {
            tier,
            duplicateRejections: existing.duplicateRejectionsCount,
            validationRejections: existing.validationRejectionsCount,
            attemptsUsed: existing.attemptCount
          }
        };
      }
    }

    // 2. Create durable job BEFORE calling Gemini
    const job = await this.repository.createGenerationJob(actor.tenant, {
      schoolId: actor.schoolId,
      applicationInstanceId: actor.applicationInstanceId,
      idempotencyKey: request.idempotencyKey,
      correlationId,
      jobKind: 'question_bank_batch',
      subjectReferenceId: request.subjectReferenceId,
      classGradeName: request.classGradeName,
      curriculumVersionId: request.curriculumVersionId || 'NERDC-9YEAR-BASIC-2024',
      topicReferenceIds: topicIds,
      requestPayload: request as unknown as Record<string, unknown>,
      maxAttempts: this.maxDuplicateRetries,
      requestedBy: actor.userId,
      requestedByRole: actor.role
    });

    try {
      // 3. Retrieve approved & published central textbook content
      const grounding = await this.textbookProvider.retrieveApprovedTextbookPackage(actor.tenant, {
        subjectReferenceId: request.subjectReferenceId,
        classGradeName: request.classGradeName,
        curriculumVersionId: request.curriculumVersionId,
        topicReferenceIds: topicIds,
        ...(request.chapterId ? { chapterIds: [request.chapterId] } : {}),
        ...(request.sectionId ? { sectionId: request.sectionId } : {})
      });

      await this.repository.updateGenerationJob(actor.tenant, actor.applicationInstanceId, job.id, {
        textbookSourceIds: [grounding.textbookId],
        startedAt: new Date().toISOString()
      });

      await this.repository.recordGenerationHistory(actor.tenant, {
        schoolId: actor.schoolId,
        applicationInstanceId: actor.applicationInstanceId,
        jobId: job.id,
        attemptNumber: 1,
        stage: 'textbook_retrieval',
        outcome: 'succeeded',
        details: {
          textbookId: grounding.textbookId,
          chaptersCount: grounding.chapters.length,
          objectivesCount: grounding.learningObjectives.length
        }
      });

      // 4. Generate, validate, and deduplicate via Gemini
      const loopResult = await this.runGroundedUniqueQuestionLoop({
        actor,
        job,
        grounding,
        specs: [
          {
            questionType: request.questionType,
            count,
            marksPerQuestion: request.marksPerQuestion || defaultMarksForType(request.questionType),
            difficulty: request.difficulty || 'Balanced',
            cognitiveDemand: request.cognitiveDemand || 'Application'
          }
        ],
        tier,
        additionalTeacherGuidance: request.additionalTeacherGuidance
      });

      // 5. Persist questions strictly to this school's question bank (default pending_review)
      const persistedQuestions = await this.repository.persistGeneratedQuestions(actor.tenant, {
        schoolId: actor.schoolId,
        applicationInstanceId: actor.applicationInstanceId,
        jobId: job.id,
        subjectReferenceId: grounding.subjectId,
        classGradeName: grounding.classGradeName,
        curriculumVersionId: grounding.curriculumVersionId,
        assessmentTier: tier,
        geminiModel: loopResult.geminiModel,
        promptNonce: loopResult.lastPromptNonce,
        createdBy: actor.userId,
        candidates: loopResult.accepted
      });

      const textbookGrounding = {
        textbookId: grounding.textbookId,
        textbookTitle: grounding.textbookTitle,
        textbookVersion: grounding.textbookVersion,
        curriculumVersionId: grounding.curriculumVersionId,
        chaptersUsed: grounding.chapters.map(c => ({ chapterId: c.chapterId, title: c.title }))
      };

      const completedJob = await this.repository.updateGenerationJob(
        actor.tenant,
        actor.applicationInstanceId,
        job.id,
        {
          status: 'awaiting_review',
          completedAt: new Date().toISOString(),
          resultSummary: {
            questionIds: persistedQuestions.map(q => q.id),
            questionCount: persistedQuestions.length,
            textbookGrounding
          }
        }
      );

      return {
        job: completedJob,
        questions: persistedQuestions,
        textbookGrounding,
        uniquenessReport: {
          tier,
          duplicateRejections: loopResult.duplicateRejections,
          validationRejections: loopResult.validationRejections,
          attemptsUsed: loopResult.attemptsUsed
        }
      };
    } catch (err) {
      const code = err instanceof SchoolAssessmentError ? err.code : 'GEMINI_GENERATION_FAILED';
      const msg = err instanceof Error ? err.message : String(err);
      await this.repository.updateGenerationJob(actor.tenant, actor.applicationInstanceId, job.id, {
        status: code === 'JOB_CANCELLED' ? 'cancelled' : 'failed',
        errorCode: code,
        errorMessage: msg.slice(0, 500),
        completedAt: new Date().toISOString()
      }).catch(() => {});
      throw err;
    }
  }

  /**
   * Generates parallel variable question forms for a school grounded in approved textbook content.
   */
  async generateVariableQuestions(
    actor: VerifiedAssessmentActor,
    request: GenerateVariableQuestionsRequest,
    correlationId: string = crypto.randomUUID()
  ): Promise<QuestionGenerationOutcome> {
    this.assertAuthorized(actor, 'assessments.generate');

    const variantCount = Math.floor(Number(request.variantCount || 3));
    if (variantCount < 2 || variantCount > 12) {
      throw new SchoolAssessmentError(
        'VALIDATION_ERROR',
        'variantCount must be between 2 and 12 for variable question generation.',
        400
      );
    }

    const qType: SchoolAssessmentQuestionType = request.questionType || 'calculation';
    const job = await this.repository.createGenerationJob(actor.tenant, {
      schoolId: actor.schoolId,
      applicationInstanceId: actor.applicationInstanceId,
      idempotencyKey: request.idempotencyKey,
      correlationId,
      jobKind: 'variable_questions',
      subjectReferenceId: request.subjectReferenceId,
      classGradeName: request.classGradeName,
      curriculumVersionId: request.curriculumVersionId || 'NERDC-9YEAR-BASIC-2024',
      topicReferenceIds: [request.topicReferenceId],
      requestPayload: request as unknown as Record<string, unknown>,
      maxAttempts: this.maxDuplicateRetries,
      requestedBy: actor.userId,
      requestedByRole: actor.role
    });

    try {
      const grounding = await this.textbookProvider.retrieveApprovedTextbookPackage(actor.tenant, {
        subjectReferenceId: request.subjectReferenceId,
        classGradeName: request.classGradeName,
        curriculumVersionId: request.curriculumVersionId,
        topicReferenceIds: [request.topicReferenceId]
      });

      await this.repository.updateGenerationJob(actor.tenant, actor.applicationInstanceId, job.id, {
        textbookSourceIds: [grounding.textbookId],
        startedAt: new Date().toISOString()
      });

      const loopResult = await this.runGroundedUniqueQuestionLoop({
        actor,
        job,
        grounding,
        specs: [
          {
            questionType: qType,
            count: variantCount,
            marksPerQuestion: request.marksPerQuestion || defaultMarksForType(qType),
            difficulty: request.difficulty || 'Medium',
            cognitiveDemand: 'Application'
          }
        ],
        tier: 'classroom_test',
        isVariableBatch: true
      });

      const persistedQuestions = await this.repository.persistGeneratedQuestions(actor.tenant, {
        schoolId: actor.schoolId,
        applicationInstanceId: actor.applicationInstanceId,
        jobId: job.id,
        subjectReferenceId: grounding.subjectId,
        classGradeName: grounding.classGradeName,
        curriculumVersionId: grounding.curriculumVersionId,
        assessmentTier: 'classroom_test',
        geminiModel: loopResult.geminiModel,
        promptNonce: loopResult.lastPromptNonce,
        createdBy: actor.userId,
        candidates: loopResult.accepted
      });

      const textbookGrounding = {
        textbookId: grounding.textbookId,
        textbookTitle: grounding.textbookTitle,
        textbookVersion: grounding.textbookVersion,
        curriculumVersionId: grounding.curriculumVersionId,
        chaptersUsed: grounding.chapters.map(c => ({ chapterId: c.chapterId, title: c.title }))
      };

      const completedJob = await this.repository.updateGenerationJob(
        actor.tenant,
        actor.applicationInstanceId,
        job.id,
        {
          status: 'awaiting_review',
          completedAt: new Date().toISOString(),
          resultSummary: {
            questionIds: persistedQuestions.map(q => q.id),
            variantCount: persistedQuestions.length,
            textbookGrounding
          }
        }
      );

      return {
        job: completedJob,
        questions: persistedQuestions,
        textbookGrounding,
        uniquenessReport: {
          tier: 'classroom_test',
          duplicateRejections: loopResult.duplicateRejections,
          validationRejections: loopResult.validationRejections,
          attemptsUsed: loopResult.attemptsUsed
        }
      };
    } catch (err) {
      const code = err instanceof SchoolAssessmentError ? err.code : 'GEMINI_GENERATION_FAILED';
      const msg = err instanceof Error ? err.message : String(err);
      await this.repository.updateGenerationJob(actor.tenant, actor.applicationInstanceId, job.id, {
        status: code === 'JOB_CANCELLED' ? 'cancelled' : 'failed',
        errorCode: code,
        errorMessage: msg.slice(0, 500),
        completedAt: new Date().toISOString()
      }).catch(() => {});
      throw err;
    }
  }

  /**
   * Generates a complete school-owned assessment paper (Classroom Test, Continuous Assessment,
   * Mid-Term Exam, End-of-Term Exam, WAEC/NECO/BECE/JAMB Mock, Theory/Objective/Practical paper),
   * grounded in approved central textbook material and verified unique across schools.
   */
  async generateSchoolAssessment(
    actor: VerifiedAssessmentActor,
    request: GenerateSchoolAssessmentRequest,
    correlationId: string = crypto.randomUUID()
  ): Promise<SchoolAssessmentGenerationOutcome> {
    this.assertAuthorized(actor, 'assessments.generate');

    const tier = tierForCategory(request.assessmentCategory);

    // Build requested question specifications
    const specs: Array<{
      questionType: SchoolAssessmentQuestionType;
      count: number;
      marksPerQuestion: number;
      difficulty?: 'Easy' | 'Medium' | 'Hard' | 'Balanced';
      cognitiveDemand?: string;
    }> = [];

    const addSpec = (type: SchoolAssessmentQuestionType, count?: number) => {
      const n = Math.floor(Number(count || 0));
      if (n > 0) {
        specs.push({
          questionType: type,
          count: n,
          marksPerQuestion: defaultMarksForType(type),
          difficulty: 'Balanced'
        });
      }
    };

    addSpec('objective', request.objectiveCount);
    addSpec('short_answer', request.shortAnswerCount);
    addSpec('theory', request.theoryCount);
    addSpec('essay', request.essayCount);
    addSpec('calculation', request.calculationCount);
    addSpec('practical', request.practicalCount);
    addSpec('diagram', request.diagramCount);
    addSpec('application', request.applicationCount);

    if (specs.length === 0) {
      // Sensible category defaults
      if (request.assessmentCategory === 'objective_paper') {
        addSpec('objective', 10);
      } else if (request.assessmentCategory === 'theory_paper') {
        addSpec('theory', 4);
      } else if (request.assessmentCategory === 'practical_assessment') {
        addSpec('practical', 2);
      } else if (request.assessmentCategory === 'classroom_test') {
        addSpec('objective', 4);
        addSpec('short_answer', 2);
      } else {
        addSpec('objective', 5);
        addSpec('theory', 2);
      }
    }

    // 1. Idempotency check
    if (request.idempotencyKey) {
      const existing = await this.repository.findJobByIdempotencyKey(
        actor.tenant,
        actor.applicationInstanceId,
        request.idempotencyKey
      );
      if (existing && (existing.status === 'awaiting_review' || existing.status === 'completed')) {
        const examId = String(existing.resultSummary?.examId || '');
        const exam = examId
          ? await this.repository.getSchoolExamConfiguration(
              actor.tenant,
              actor.applicationInstanceId,
              examId
            )
          : null;
        if (exam) {
          const questions = await this.repository.getQuestionsByIds(
            actor.tenant,
            actor.applicationInstanceId,
            exam.selectedQuestionIds
          );
          return {
            job: existing,
            exam,
            questions,
            markingScheme: [],
            textbookGrounding: (existing.resultSummary?.textbookGrounding as SchoolAssessmentGenerationOutcome['textbookGrounding']) || {
              textbookId: existing.textbookSourceIds[0] || '',
              textbookTitle: '',
              textbookVersion: '',
              curriculumVersionId: existing.curriculumVersionId,
              chaptersUsed: []
            },
            uniquenessReport: {
              tier,
              duplicateRejections: existing.duplicateRejectionsCount,
              validationRejections: existing.validationRejectionsCount,
              attemptsUsed: existing.attemptCount,
              compositionQuestionOverlap: 0,
              compositionSkeletonOverlap: 0,
              compositionCentroidCosine: 0
            }
          };
        }
      }
    }

    // 2. Create durable job BEFORE calling Gemini
    const job = await this.repository.createGenerationJob(actor.tenant, {
      schoolId: actor.schoolId,
      applicationInstanceId: actor.applicationInstanceId,
      idempotencyKey: request.idempotencyKey,
      correlationId,
      jobKind: request.assessmentCategory,
      subjectReferenceId: request.subjectReferenceId,
      classGradeName: request.classGradeName,
      curriculumVersionId: request.curriculumVersionId || 'NERDC-9YEAR-BASIC-2024',
      topicReferenceIds: request.topicReferenceIds || [],
      requestPayload: request as unknown as Record<string, unknown>,
      maxAttempts: this.maxDuplicateRetries,
      requestedBy: actor.userId,
      requestedByRole: actor.role
    });

    try {
      // 3. Retrieve authoritative approved & published textbook material
      const grounding = await this.textbookProvider.retrieveApprovedTextbookPackage(actor.tenant, {
        subjectReferenceId: request.subjectReferenceId,
        classGradeName: request.classGradeName,
        curriculumVersionId: request.curriculumVersionId,
        topicReferenceIds: request.topicReferenceIds,
        chapterIds: request.chapterIds
      });

      await this.repository.updateGenerationJob(actor.tenant, actor.applicationInstanceId, job.id, {
        textbookSourceIds: [grounding.textbookId],
        startedAt: new Date().toISOString()
      });

      // 4. Optional explicitly authorized within-school question reuse (NEVER cross-school, MUST be approved)
      let reusedQuestions: GeneratedAssessmentQuestionDto[] = [];
      const reuseCanonicalHashes = new Set<string>();
      if (request.authorizedReuseQuestionIds && request.authorizedReuseQuestionIds.length > 0) {
        reusedQuestions = await this.repository.getQuestionsByIds(
          actor.tenant,
          actor.applicationInstanceId,
          request.authorizedReuseQuestionIds
        );
        const reuseEligibility = evaluateQuestionsEligibilityForExam(
          request.authorizedReuseQuestionIds,
          reusedQuestions.map(
            (q): QuestionEligibilityCandidate => ({
              id: q.id,
              tenantId: q.tenantId,
              applicationInstanceId: q.applicationInstanceId,
              subjectReferenceId: q.subjectReferenceId,
              classGradeName: q.classGradeName,
              reviewStatus: q.reviewStatus,
              archivedAt: null,
              sourceType: q.sourceType,
              stem: q.stem,
              questionType: q.questionType,
              options: q.options,
              correctAnswer: q.correctAnswer,
              marks: q.marks
            })
          ),
          {
            tenantId: actor.tenant.tenantId,
            applicationInstanceId: actor.applicationInstanceId,
            subjectReferenceId: grounding.subjectId,
            classGradeName: grounding.classGradeName
          }
        );
        if (!reuseEligibility.eligible) {
          throw new SchoolAssessmentError(
            reuseEligibility.errorCode || 'UNAPPROVED_QUESTIONS_BLOCKED',
            `Authorized reuse blocked: ${reuseEligibility.message}`,
            422,
            { ineligibleQuestions: reuseEligibility.ineligibleQuestions }
          );
        }
        for (const rq of reusedQuestions) {
          if (rq.canonicalStemHash) reuseCanonicalHashes.add(rq.canonicalStemHash);
        }
      }

      // 5. Generate new textbook-grounded unique questions via Gemini
      const loopResult = await this.runGroundedUniqueQuestionLoop({
        actor,
        job,
        grounding,
        specs,
        tier,
        assessmentCategory: request.assessmentCategory,
        examBodyStandard: request.examBodyStandard,
        allowAuthorizedReuseCanonicalHashes: reuseCanonicalHashes,
        existingAssessmentCheck: true
      });

      const newlyPersisted = await this.repository.persistGeneratedQuestions(actor.tenant, {
        schoolId: actor.schoolId,
        applicationInstanceId: actor.applicationInstanceId,
        jobId: job.id,
        subjectReferenceId: grounding.subjectId,
        classGradeName: grounding.classGradeName,
        curriculumVersionId: grounding.curriculumVersionId,
        assessmentTier: tier,
        geminiModel: loopResult.geminiModel,
        promptNonce: loopResult.lastPromptNonce,
        createdBy: actor.userId,
        candidates: loopResult.accepted
      });

      const allQuestions = [...reusedQuestions, ...newlyPersisted];
      const allFingerprints: QuestionFingerprint[] = [
        ...reusedQuestions.map(q => ({
          canonicalHash: q.canonicalStemHash || crypto.createHash('sha256').update(q.stem).digest('hex'),
          skeletonHash: q.skeletonHash || crypto.createHash('sha256').update(q.stem).digest('hex'),
          shingleHashes: [],
          semanticVector: [],
          embeddingModel: 'lexical_hash_v1'
        })),
        ...loopResult.accepted.map(c => c.fingerprint)
      ];

      const markingScheme: ConfidentialMarkingSchemeEntryDto[] = allQuestions.map((q, idx) => ({
        questionNumber: idx + 1,
        questionId: q.id,
        section:
          q.questionType === 'objective'
            ? 'Section A (Objective)'
            : q.questionType === 'practical'
            ? 'Section C (Practical)'
            : 'Section B (Theory)',
        totalMarks: q.marks,
        modelAnswer: q.explanation || q.correctAnswer,
        stepBreakdown: q.markingRubric || [
          { stepDescription: `Correct answer: ${q.correctAnswer}`, marksAwarded: q.marks }
        ],
        partialCreditRules:
          q.questionType === 'objective'
            ? 'Award full marks for the exact matching option key.'
            : 'Award method and accuracy marks per rubric step.'
      }));

      const totalMarks = allQuestions.reduce((sum, q) => sum + q.marks, 0);
      const uniqueTextbookRefs = Array.from(
        new Map(
          loopResult.accepted.map(c => [
            `${c.groundingRef.textbookId}:${c.groundingRef.chapterId}:${c.groundingRef.sectionId}`,
            c.groundingRef
          ])
        ).values()
      );

      const examTitle =
        request.title?.trim() ||
        `${grounding.classGradeName} ${grounding.subjectName} — ${request.assessmentCategory.replace(/_/g, ' ').replace(/\b\w/g, m => m.toUpperCase())} (${request.term})`;

      const instructions =
        request.instructions && request.instructions.length > 0
          ? request.instructions
          : loopResult.instructions.length > 0
          ? loopResult.instructions
          : [
              'Answer all questions clearly and show all working where applicable.',
              `Total Marks: ${totalMarks}. Time Allowed: ${request.durationMinutes || 60} minutes.`,
              'This assessment is grounded in approved NERDC curriculum textbook units.'
            ];

      const exam = await this.repository.createSchoolExamConfiguration(actor.tenant, {
        schoolId: actor.schoolId,
        applicationInstanceId: actor.applicationInstanceId,
        jobId: job.id,
        title: examTitle,
        assessmentCategory: request.assessmentCategory,
        examBodyStandard: request.examBodyStandard || null,
        subjectReferenceId: grounding.subjectId,
        classGradeName: grounding.classGradeName,
        term: request.term,
        academicSession: request.academicSession || '2026/2027',
        curriculumVersionId: grounding.curriculumVersionId,
        durationMinutes: request.durationMinutes || 60,
        totalMarks,
        instructions,
        selectedQuestions: allQuestions,
        questionFingerprints: allFingerprints,
        textbookReferences: uniqueTextbookRefs,
        markingScheme,
        createdBy: actor.userId,
        authorizedReuseQuestionIds: request.authorizedReuseQuestionIds,
        authorizedReuseReason: request.authorizedReuseReason
      });

      const textbookGrounding = {
        textbookId: grounding.textbookId,
        textbookTitle: grounding.textbookTitle,
        textbookVersion: grounding.textbookVersion,
        curriculumVersionId: grounding.curriculumVersionId,
        chaptersUsed: grounding.chapters.map(c => ({ chapterId: c.chapterId, title: c.title }))
      };

      const completedJob = await this.repository.updateGenerationJob(
        actor.tenant,
        actor.applicationInstanceId,
        job.id,
        {
          status: 'awaiting_review',
          completedAt: new Date().toISOString(),
          resultSummary: {
            examId: exam.id,
            examCode: exam.examCode,
            questionIds: allQuestions.map(q => q.id),
            totalMarks,
            textbookGrounding
          }
        }
      );

      const canReadMarkingScheme = actor.permissions.has('assessments.marking_scheme.read');
      return {
        job: completedJob,
        exam,
        questions: allQuestions,
        markingScheme: canReadMarkingScheme ? markingScheme : [],
        textbookGrounding,
        uniquenessReport: {
          tier,
          duplicateRejections: loopResult.duplicateRejections,
          validationRejections: loopResult.validationRejections,
          attemptsUsed: loopResult.attemptsUsed,
          compositionQuestionOverlap: loopResult.compositionReport?.questionOverlapRatio || 0,
          compositionSkeletonOverlap: loopResult.compositionReport?.skeletonOverlapRatio || 0,
          compositionCentroidCosine: loopResult.compositionReport?.centroidCosine || 0
        }
      };
    } catch (err) {
      const code = err instanceof SchoolAssessmentError ? err.code : 'GEMINI_GENERATION_FAILED';
      const msg = err instanceof Error ? err.message : String(err);
      await this.repository.updateGenerationJob(actor.tenant, actor.applicationInstanceId, job.id, {
        status: code === 'JOB_CANCELLED' ? 'cancelled' : 'failed',
        errorCode: code,
        errorMessage: msg.slice(0, 500),
        completedAt: new Date().toISOString()
      }).catch(() => {});
      throw err;
    }
  }

  async reviewExam(
    actor: VerifiedAssessmentActor,
    examId: string,
    decision: 'submitted' | 'approved' | 'rejected' | 'changes_requested',
    notes: string
  ): Promise<SchoolExamConfigurationDto> {
    this.assertAuthorized(actor, 'assessments.review');
    return this.repository.reviewSchoolExam(actor.tenant, {
      schoolId: actor.schoolId,
      applicationInstanceId: actor.applicationInstanceId,
      examId,
      decision,
      reviewerId: actor.userId,
      reviewerRole: actor.role,
      notes
    });
  }

  async publishExamSnapshot(
    actor: VerifiedAssessmentActor,
    examId: string,
    notes?: string
  ): Promise<PublishedExamSnapshotDto> {
    this.assertAuthorized(actor, 'assessments.publish');
    return this.repository.publishImmutableExamSnapshot(actor.tenant, {
      schoolId: actor.schoolId,
      applicationInstanceId: actor.applicationInstanceId,
      examId,
      publishedBy: actor.userId,
      publishedByRole: actor.role,
      notes
    });
  }

  async getStudentSafeSnapshot(
    actor: VerifiedAssessmentActor,
    examId: string
  ): Promise<PublishedExamSnapshotDto> {
    this.assertAuthorized(actor, 'assessments.read');
    const snapshot = await this.repository.getPublishedExamSnapshot(
      actor.tenant,
      actor.applicationInstanceId,
      examId,
      { includeConfidentialKeys: false }
    );
    if (!snapshot) {
      throw new SchoolAssessmentError('NOT_FOUND', 'Published examination snapshot not found.', 404);
    }
    // Defense-in-depth: guarantee confidential keys are never attached on student-facing reads
    const { answerKeys: _a, markingSchemes: _m, ...studentSafe } = snapshot;
    return studentSafe;
  }

  async getConfidentialMarkingScheme(
    actor: VerifiedAssessmentActor,
    examId: string
  ): Promise<PublishedExamSnapshotDto> {
    this.assertAuthorized(actor, 'assessments.marking_scheme.read');
    const snapshot = await this.repository.getPublishedExamSnapshot(
      actor.tenant,
      actor.applicationInstanceId,
      examId,
      { includeConfidentialKeys: true }
    );
    if (!snapshot) {
      throw new SchoolAssessmentError('NOT_FOUND', 'Published examination snapshot not found.', 404);
    }
    if (this.repository.recordMarkingSchemeAccessAudit) {
      await this.repository.recordMarkingSchemeAccessAudit(actor.tenant, {
        schoolId: actor.schoolId,
        applicationInstanceId: actor.applicationInstanceId,
        examConfigurationId: snapshot.examConfigurationId,
        snapshotId: snapshot.id,
        actorUserId: actor.userId,
        actorRole: actor.role
      });
    }
    return snapshot;
  }

  async getPrintableExamPaper(
    actor: VerifiedAssessmentActor,
    examId: string,
    options?: {
      paperVariant?: 'A' | 'B' | 'C' | 'D';
      includeOmrSheet?: boolean;
      schoolName?: string;
      schoolAddress?: string;
      schoolMotto?: string;
      centerCode?: string;
      principalName?: string;
      subjectTeacherName?: string;
    }
  ): Promise<PrintableExamDocumentDto> {
    this.assertAuthorized(actor, 'assessments.read');
    const snapshot = await this.repository.getPublishedExamSnapshot(
      actor.tenant,
      actor.applicationInstanceId,
      examId,
      { includeConfidentialKeys: false }
    );
    if (!snapshot || snapshot.publicationStatus !== 'published') {
      throw new SchoolAssessmentError(
        'NOT_FOUND',
        'Printable examination papers can only be generated from an approved, published immutable examination snapshot.',
        404
      );
    }

    const paperVariant: 'A' | 'B' | 'C' | 'D' =
      options?.paperVariant === 'B' || options?.paperVariant === 'C' || options?.paperVariant === 'D'
        ? options.paperVariant
        : 'A';
    const includeOmrSheet = options?.includeOmrSheet !== false;

    // Group student-safe questions strictly from the immutable snapshot (zero answer keys / marking schemes)
    const sectionOrder = [
      { code: 'A', title: 'Section A (Objective)' },
      { code: 'B', title: 'Section B (Theory)' },
      { code: 'C', title: 'Section C (Practical)' }
    ];

    const grouped = new Map<string, StudentSafeSnapshotQuestionDto[]>();
    for (const q of snapshot.studentQuestions) {
      const safeQuestion: StudentSafeSnapshotQuestionDto = {
        questionNumber: q.questionNumber,
        section: q.section,
        questionId: q.questionId,
        questionVersion: q.questionVersion,
        questionType: q.questionType,
        stem: q.stem,
        options: q.options ? q.options.map(o => ({ key: o.key, text: o.text })) : null,
        marks: q.marks,
        difficulty: q.difficulty,
        topicReferenceId: q.topicReferenceId,
        diagramDescription: q.diagramDescription ?? null
      };
      const list = grouped.get(safeQuestion.section) || [];
      list.push(safeQuestion);
      grouped.set(safeQuestion.section, list);
    }

    // Deterministic, reproducible shuffling of Section A for variants B/C/D
    if (paperVariant !== 'A') {
      const objList = grouped.get('Section A (Objective)');
      if (objList && objList.length > 1) {
        const sorted = [...objList].sort((a, b) => {
          const ha = crypto
            .createHash('sha256')
            .update(`${snapshot.snapshotSha256}:${paperVariant}:${a.questionId}`)
            .digest('hex');
          const hb = crypto
            .createHash('sha256')
            .update(`${snapshot.snapshotSha256}:${paperVariant}:${b.questionId}`)
            .digest('hex');
          return ha.localeCompare(hb);
        });
        grouped.set('Section A (Objective)', sorted);
      }
    }

    let runningNumber = 1;
    const sections: PrintableExamSectionDto[] = [];
    for (const def of sectionOrder) {
      const items = grouped.get(def.title);
      if (!items || items.length === 0) continue;
      const renumbered = items.map(item => ({
        ...item,
        questionNumber: runningNumber++
      }));
      sections.push({
        sectionCode: def.code,
        sectionTitle: def.title,
        questionCount: renumbered.length,
        sectionMarks: renumbered.reduce((sum, q) => sum + Number(q.marks || 0), 0),
        questions: renumbered
      });
      grouped.delete(def.title);
    }

    for (const [customTitle, items] of grouped.entries()) {
      if (items.length === 0) continue;
      const renumbered = items.map(item => ({
        ...item,
        questionNumber: runningNumber++
      }));
      sections.push({
        sectionCode: String.fromCharCode(65 + sections.length),
        sectionTitle: customTitle,
        questionCount: renumbered.length,
        sectionMarks: renumbered.reduce((sum, q) => sum + Number(q.marks || 0), 0),
        questions: renumbered
      });
    }

    let printAuditId: string | null = null;
    let generatedAt = new Date().toISOString();
    if (this.repository.recordExamPrintAudit) {
      const audit = await this.repository.recordExamPrintAudit(actor.tenant, {
        schoolId: actor.schoolId,
        applicationInstanceId: actor.applicationInstanceId,
        examConfigurationId: snapshot.examConfigurationId,
        snapshotId: snapshot.id,
        snapshotVersion: snapshot.snapshotVersion,
        snapshotSha256: snapshot.snapshotSha256,
        paperVariant,
        includeOmrSheet,
        printedBy: actor.userId,
        printedByRole: actor.role,
        metadata: {
          schoolName: options?.schoolName || null,
          centerCode: options?.centerCode || null,
          totalQuestions: runningNumber - 1
        }
      });
      printAuditId = audit.id;
      generatedAt = audit.printedAt;
    }

    return {
      documentKind: 'official_student_examination_paper',
      printAuditId,
      generatedAt,
      printedBy: actor.userId,
      printedByRole: actor.role,
      schoolIdentity: {
        tenantId: snapshot.tenantId,
        schoolId: snapshot.schoolId,
        applicationInstanceId: snapshot.applicationInstanceId,
        schoolName: options?.schoolName?.trim() || 'Authorized Curriculum Server School',
        ...(options?.schoolAddress ? { schoolAddress: options.schoolAddress.trim() } : {}),
        ...(options?.schoolMotto ? { schoolMotto: options.schoolMotto.trim() } : {}),
        ...(options?.centerCode ? { centerCode: options.centerCode.trim() } : {}),
        ...(options?.principalName ? { principalName: options.principalName.trim() } : {}),
        ...(options?.subjectTeacherName ? { subjectTeacherName: options.subjectTeacherName.trim() } : {})
      },
      examinationIdentity: {
        examConfigurationId: snapshot.examConfigurationId,
        snapshotId: snapshot.id,
        snapshotVersion: snapshot.snapshotVersion,
        snapshotSha256: snapshot.snapshotSha256,
        verificationReference: `CS-SNAP-${snapshot.snapshotSha256.slice(0, 12).toUpperCase()}-V${snapshot.snapshotVersion}-${paperVariant}`,
        examCode: snapshot.examCode,
        title: snapshot.title,
        subjectReferenceId: snapshot.subjectReferenceId,
        classGradeName: snapshot.classGradeName,
        assessmentCategory: snapshot.assessmentCategory,
        examBodyStandard: snapshot.examBodyStandard,
        academicSession: snapshot.academicSession,
        term: snapshot.term,
        curriculumVersionId: snapshot.curriculumVersionId,
        durationMinutes: snapshot.durationMinutes,
        totalMarks: snapshot.totalMarks,
        paperVariant,
        includeOmrSheet,
        publishedAt: snapshot.publishedAt,
        publishedBy: snapshot.publishedBy
      },
      instructions: snapshot.instructions,
      sections,
      totalQuestions: runningNumber - 1,
      containsConfidentialAnswerKeys: false
    };
  }

  async editQuestionBankItem(
    actor: VerifiedAssessmentActor,
    questionId: string,
    patch: {
      stem?: string;
      correctAnswer?: string;
      explanation?: string;
      marks?: number;
      changeReason?: string;
    }
  ): Promise<GeneratedAssessmentQuestionDto> {
    this.assertAuthorized(actor, 'question_bank.manage');
    return this.repository.updateQuestionContent(actor.tenant, actor.applicationInstanceId, questionId, {
      ...patch,
      changeReason: patch.changeReason || 'teacher_revision',
      authoredBy: actor.userId
    });
  }

  async getJob(actor: VerifiedAssessmentActor, jobId: string): Promise<AssessmentGenerationJobDto> {
    this.assertAuthorized(actor, 'assessments.read');
    const job = await this.repository.getGenerationJob(actor.tenant, actor.applicationInstanceId, jobId);
    if (!job) {
      throw new SchoolAssessmentError('NOT_FOUND', 'Assessment generation job not found.', 404);
    }
    return job;
  }

  async listJobs(actor: VerifiedAssessmentActor, limit?: number): Promise<AssessmentGenerationJobDto[]> {
    this.assertAuthorized(actor, 'assessments.read');
    return this.repository.listGenerationJobs(actor.tenant, actor.applicationInstanceId, limit);
  }

  async cancelJob(actor: VerifiedAssessmentActor, jobId: string): Promise<AssessmentGenerationJobDto> {
    this.assertAuthorized(actor, 'assessments.generate');
    return this.repository.cancelGenerationJob(
      actor.tenant,
      actor.applicationInstanceId,
      jobId,
      actor.userId
    );
  }

  async recoverInterruptedJobs(
    actor: VerifiedAssessmentActor,
    staleMinutes = 5
  ): Promise<AssessmentGenerationJobDto[]> {
    this.assertAuthorized(actor, 'assessments.generate');
    const cutoff = new Date(Date.now() - Math.max(1, staleMinutes) * 60_000).toISOString();
    return this.repository.recoverInterruptedJobs(actor.tenant, actor.applicationInstanceId, cutoff);
  }

  async listExams(
    actor: VerifiedAssessmentActor,
    filters?: { subjectReferenceId?: string; classGradeName?: string; assessmentCategory?: SchoolAssessmentCategory }
  ): Promise<SchoolExamConfigurationDto[]> {
    this.assertAuthorized(actor, 'assessments.read');
    return this.repository.listSchoolExamConfigurations(actor.tenant, actor.applicationInstanceId, filters);
  }

  async getExam(actor: VerifiedAssessmentActor, examId: string): Promise<SchoolExamConfigurationDto> {
    this.assertAuthorized(actor, 'assessments.read');
    const exam = await this.repository.getSchoolExamConfiguration(
      actor.tenant,
      actor.applicationInstanceId,
      examId
    );
    if (!exam) {
      throw new SchoolAssessmentError('NOT_FOUND', 'Examination not found for this school.', 404);
    }
    return exam;
  }

  async getUsageSummary(actor: VerifiedAssessmentActor): Promise<SchoolAiUsageSummaryDto> {
    this.assertAuthorized(actor, 'assessments.usage.read');
    return this.repository.getSchoolAiUsageSummary(
      actor.tenant,
      actor.applicationInstanceId,
      actor.schoolId
    );
  }
}
