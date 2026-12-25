import crypto from 'node:crypto';
import type {
  AssessmentExamBodyStandard,
  AssessmentGenerationJobDto,
  AssessmentUniquenessTier,
  ConfidentialMarkingSchemeEntryDto,
  ExamCompositionValidationResult,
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
  StudentSafeSnapshotQuestionDto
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
import {
  assertSeparationOfDuties,
  validateExamComposition
} from './examinationEcosystemContract';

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
    case 'true_false':
      return 1;
    case 'fill_in_the_gap':
      return 2;
    case 'short_answer':
      return 3;
    case 'structured':
      return 6;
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

  private async assertSchoolAiQuotaAllowsGeneration(actor: VerifiedAssessmentActor): Promise<void> {
    if (!this.repository.getSchoolAiQuota || !this.repository.getDailyAndMonthlyUsage) {
      return;
    }
    const quota = await this.repository.getSchoolAiQuota(actor.tenant, actor.applicationInstanceId);
    if (!quota) return;

    if (quota.isSuspended) {
      throw new SchoolAssessmentError(
        'AI_QUOTA_EXCEEDED',
        `AI question generation is currently suspended for this school: ${quota.suspensionReason || 'administrative hold'}.`,
        429,
        { schoolId: actor.schoolId, suspended: true }
      );
    }

    const usage = await this.repository.getDailyAndMonthlyUsage(actor.tenant, actor.applicationInstanceId);
    if (usage.activeJobs >= quota.maxConcurrentJobs) {
      throw new SchoolAssessmentError(
        'AI_QUOTA_EXCEEDED',
        `Concurrent AI generation limit reached (${usage.activeJobs}/${quota.maxConcurrentJobs}). Wait for active jobs to finish before launching another.`,
        429,
        { activeJobs: usage.activeJobs, maxConcurrentJobs: quota.maxConcurrentJobs }
      );
    }
    if (usage.dailyTokens >= quota.dailyTokenLimit) {
      throw new SchoolAssessmentError(
        'AI_QUOTA_EXCEEDED',
        `Daily school AI token quota exceeded (${usage.dailyTokens}/${quota.dailyTokenLimit} tokens).`,
        429,
        { dailyTokens: usage.dailyTokens, dailyTokenLimit: quota.dailyTokenLimit }
      );
    }
    if (usage.monthlyTokens >= quota.monthlyTokenLimit) {
      throw new SchoolAssessmentError(
        'AI_QUOTA_EXCEEDED',
        `Monthly school AI token quota exceeded (${usage.monthlyTokens}/${quota.monthlyTokenLimit} tokens).`,
        429,
        { monthlyTokens: usage.monthlyTokens, monthlyTokenLimit: quota.monthlyTokenLimit }
      );
    }
    if (usage.monthlyCostUsd >= quota.monthlyCostCapUsd) {
      throw new SchoolAssessmentError(
        'AI_QUOTA_EXCEEDED',
        `Monthly school AI cost cap reached ($${usage.monthlyCostUsd.toFixed(2)} / $${quota.monthlyCostCapUsd.toFixed(2)}).`,
        429,
        { monthlyCostUsd: usage.monthlyCostUsd, monthlyCostCapUsd: quota.monthlyCostCapUsd }
      );
    }
  }

  private async evaluateIdempotencyKey(
    actor: VerifiedAssessmentActor,
    idempotencyKey?: string
  ): Promise<AssessmentGenerationJobDto | null> {
    if (!idempotencyKey) return null;
    const existing = await this.repository.findJobByIdempotencyKey(
      actor.tenant,
      actor.applicationInstanceId,
      idempotencyKey
    );
    if (!existing) return null;

    if (
      existing.status === 'queued' ||
      existing.status === 'running' ||
      existing.status === 'validating' ||
      existing.status === 'deduplicating'
    ) {
      throw new SchoolAssessmentError(
        'CONFLICT',
        `An AI generation job (${existing.id}) with this idempotencyKey is already in progress (${existing.status}). Poll job status instead of retrying.`,
        409,
        { existingJobId: existing.id, status: existing.status }
      );
    }

    if (existing.status === 'recoverable' || existing.status === 'interrupted') {
      throw new SchoolAssessmentError(
        'CONFLICT',
        `Generation job (${existing.id}) was interrupted with preserved checkpoint progress. Resume it via /jobs/${existing.id}/resume to avoid duplicate generation.`,
        409,
        { existingJobId: existing.id, status: existing.status, recoverable: true }
      );
    }

    if (existing.status === 'awaiting_review' || existing.status === 'completed') {
      return existing;
    }

    return null;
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

      const remainingCount = Array.from(remainingByType.values()).reduce((sum, cfg) => sum + cfg.count, 0);
      await this.repository.updateGenerationJob(actor.tenant, actor.applicationInstanceId, job.id, {
        duplicateRejectionsCount: duplicateRejections,
        validationRejectionsCount: validationRejections,
        lastCheckpointAt: new Date().toISOString(),
        checkpointState: {
          attempt,
          acceptedCount: accepted.length,
          remainingCount,
          lastPromptNonce,
          geminiModel
        }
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

    // 1. Idempotency check across ALL statuses (in-flight -> 409, recoverable -> 409 resume, completed -> replay)
    const existing = await this.evaluateIdempotencyKey(actor, request.idempotencyKey);
    if (existing) {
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

    await this.assertSchoolAiQuotaAllowsGeneration(actor);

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
          preservedQuestionIds: persistedQuestions.map(q => q.id),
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
    const existingVar = await this.evaluateIdempotencyKey(actor, request.idempotencyKey);
    if (existingVar) {
      const questionIds = Array.isArray(existingVar.resultSummary?.questionIds)
        ? (existingVar.resultSummary.questionIds as string[])
        : [];
      const questions = await this.repository.getQuestionsByIds(
        actor.tenant,
        actor.applicationInstanceId,
        questionIds
      );
      return {
        job: existingVar,
        questions,
        textbookGrounding: (existingVar.resultSummary?.textbookGrounding as QuestionGenerationOutcome['textbookGrounding']) || {
          textbookId: existingVar.textbookSourceIds[0] || '',
          textbookTitle: '',
          textbookVersion: '',
          curriculumVersionId: existingVar.curriculumVersionId,
          chaptersUsed: []
        },
        uniquenessReport: {
          tier: 'classroom_test',
          duplicateRejections: existingVar.duplicateRejectionsCount,
          validationRejections: existingVar.validationRejectionsCount,
          attemptsUsed: existingVar.attemptCount
        }
      };
    }

    await this.assertSchoolAiQuotaAllowsGeneration(actor);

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
    addSpec('true_false', request.trueFalseCount);
    addSpec('fill_in_the_gap', request.fillInTheGapCount);
    addSpec('short_answer', request.shortAnswerCount);
    addSpec('structured', request.structuredCount);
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

    // 1. Idempotency check across ALL job statuses
    const existing = await this.evaluateIdempotencyKey(actor, request.idempotencyKey);
    if (existing) {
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
        const canReadMarkingScheme = actor.permissions.has('assessments.marking_scheme.read');
        const replayedMarkingScheme: ConfidentialMarkingSchemeEntryDto[] = canReadMarkingScheme
          ? questions.map((q, idx) => ({
              questionNumber: idx + 1,
              questionId: q.id,
              section:
                q.questionType === 'objective' || q.questionType === 'true_false'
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
                q.questionType === 'objective' || q.questionType === 'true_false'
                  ? 'Award full marks for the exact matching option key.'
                  : 'Award method and accuracy marks per rubric step.'
            }))
          : [];
        return {
          job: existing,
          exam,
          questions,
          markingScheme: replayedMarkingScheme,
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

    await this.assertSchoolAiQuotaAllowsGeneration(actor);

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
    notes: string,
    options?: { enforceSeparationOfDuties?: boolean }
  ): Promise<SchoolExamConfigurationDto> {
    this.assertAuthorized(actor, 'assessments.review');

    if (decision === 'approved') {
      const exam = await this.repository.getSchoolExamConfiguration(
        actor.tenant,
        actor.applicationInstanceId,
        examId
      );
      if (exam) {
        const mustEnforceSod =
          options?.enforceSeparationOfDuties === true || exam.requiresSeparationOfDuties === true;
        const sod = assertSeparationOfDuties({
          creatorUserId: exam.createdBy,
          approverUserId: actor.userId,
          enforce: mustEnforceSod,
          actionDescription: `examination "${exam.examCode}"`
        });
        if (!sod.allowed) {
          throw new SchoolAssessmentError(
            'SEPARATION_OF_DUTIES_VIOLATION',
            sod.reason || 'Examination creator cannot approve their own examination.',
            403,
            { examId: exam.id, createdBy: exam.createdBy, reviewerId: actor.userId }
          );
        }
      }
    }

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

  async validateExamCompositionForExam(
    actor: VerifiedAssessmentActor,
    examId: string,
    constraints?: {
      expectedQuestionCount?: number;
      requiredTopicIds?: string[];
      requiredLearningObjectiveIds?: string[];
      requiredQuestionTypeCounts?: Record<string, number>;
      requiredDifficultyCounts?: Record<string, number>;
      requiredCognitiveLevels?: Record<string, number>;
      allowAiPracticeQuestions?: boolean;
      allowVerifiedPastQuestions?: boolean;
    }
  ): Promise<ExamCompositionValidationResult> {
    this.assertAuthorized(actor, 'assessments.read');
    const exam = await this.repository.getSchoolExamConfiguration(
      actor.tenant,
      actor.applicationInstanceId,
      examId
    );
    if (!exam) {
      throw new SchoolAssessmentError('NOT_FOUND', 'Examination not found for this school.', 404);
    }
    const questions = await this.repository.getQuestionsByIds(
      actor.tenant,
      actor.applicationInstanceId,
      exam.selectedQuestionIds
    );
    return validateExamComposition({
      tenantId: actor.tenant.tenantId,
      applicationInstanceId: actor.applicationInstanceId,
      subjectReferenceId: exam.subjectReferenceId,
      classGradeName: exam.classGradeName,
      term: exam.term,
      academicSession: exam.academicSession,
      title: exam.title,
      durationMinutes: exam.durationMinutes,
      expectedTotalMarks: exam.totalMarks,
      passMark: exam.passMark,
      expectedQuestionCount: constraints?.expectedQuestionCount,
      requiredTopicIds: constraints?.requiredTopicIds,
      requiredLearningObjectiveIds: constraints?.requiredLearningObjectiveIds,
      requiredQuestionTypeCounts: constraints?.requiredQuestionTypeCounts,
      requiredDifficultyCounts: constraints?.requiredDifficultyCounts,
      requiredCognitiveLevels: constraints?.requiredCognitiveLevels,
      allowAiPracticeQuestions: constraints?.allowAiPracticeQuestions,
      allowVerifiedPastQuestions: constraints?.allowVerifiedPastQuestions,
      selectedQuestionIds: exam.selectedQuestionIds,
      loadedQuestions: questions.map(q => ({
        id: q.id,
        tenantId: q.tenantId,
        applicationInstanceId: q.applicationInstanceId,
        subjectReferenceId: q.subjectReferenceId,
        classGradeName: q.classGradeName,
        topicReferenceId: q.topicReferenceId,
        learningObjectiveIds: q.learningObjectiveIds,
        reviewStatus: q.reviewStatus,
        archivedAt: null,
        sourceType: q.sourceType,
        stem: q.stem,
        questionType: q.questionType,
        options: q.options,
        correctAnswer: q.correctAnswer,
        marks: q.marks,
        difficulty: q.difficulty,
        cognitiveDemand: q.cognitiveDemand,
        version: q.version
      }))
    });
  }

  async createExamRevision(
    actor: VerifiedAssessmentActor,
    parentExamId: string,
    patch?: {
      title?: string;
      durationMinutes?: number;
      instructions?: string[];
      selectedQuestionIds?: string[];
    }
  ): Promise<SchoolExamConfigurationDto> {
    this.assertAuthorized(actor, 'assessments.generate');
    if (!this.repository.createExamRevision) {
      throw new SchoolAssessmentError(
        'ASSESSMENT_PERSISTENCE_UNAVAILABLE',
        'Exam revision persistence is not configured on this repository.',
        503
      );
    }
    return this.repository.createExamRevision(actor.tenant, {
      schoolId: actor.schoolId,
      applicationInstanceId: actor.applicationInstanceId,
      parentExamId,
      createdBy: actor.userId,
      title: patch?.title,
      durationMinutes: patch?.durationMinutes,
      instructions: patch?.instructions,
      selectedQuestionIds: patch?.selectedQuestionIds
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

  /**
   * Safely resumes a 'recoverable' or 'interrupted' generation job, preserving
   * already-persisted questions so duplicate questions and double billing do not occur.
   */
  async resumeGenerationJob(
    actor: VerifiedAssessmentActor,
    jobId: string
  ): Promise<{
    job: AssessmentGenerationJobDto;
    preservedQuestions: GeneratedAssessmentQuestionDto[];
    newlyGeneratedQuestions: GeneratedAssessmentQuestionDto[];
  }> {
    this.assertAuthorized(actor, 'assessments.generate');
    const job = await this.repository.getGenerationJob(actor.tenant, actor.applicationInstanceId, jobId);
    if (!job) {
      throw new SchoolAssessmentError('NOT_FOUND', 'Generation job not found.', 404);
    }
    if (job.status !== 'recoverable' && job.status !== 'interrupted') {
      throw new SchoolAssessmentError(
        'CONFLICT',
        `Generation job (${job.id}) is in status "${job.status}" and cannot be resumed.`,
        409
      );
    }

    await this.assertSchoolAiQuotaAllowsGeneration(actor);

    const preservedIds = Array.isArray(job.preservedQuestionIds) ? job.preservedQuestionIds : [];
    const preservedQuestions = preservedIds.length
      ? await this.repository.getQuestionsByIds(actor.tenant, actor.applicationInstanceId, preservedIds)
      : [];

    const remainingCount = Math.max(
      0,
      Number((job.checkpointState as Record<string, unknown> | undefined)?.remainingCount || 0)
    );

    await this.repository.updateGenerationJob(actor.tenant, actor.applicationInstanceId, job.id, {
      status: 'running',
      resumedCount: (job.resumedCount || 0) + 1,
      errorCode: null,
      errorMessage: null
    });

    if (remainingCount === 0) {
      const finished = await this.repository.updateGenerationJob(actor.tenant, actor.applicationInstanceId, job.id, {
        status: 'awaiting_review',
        completedAt: new Date().toISOString(),
        preservedQuestionIds: preservedQuestions.map(q => q.id),
        resultSummary: {
          ...job.resultSummary,
          questionIds: preservedQuestions.map(q => q.id),
          questionCount: preservedQuestions.length,
          resumedFromCheckpoint: true
        }
      });
      await this.repository.recordGenerationHistory(actor.tenant, {
        schoolId: actor.schoolId,
        applicationInstanceId: actor.applicationInstanceId,
        jobId: job.id,
        attemptNumber: job.attemptCount + 1,
        stage: 'recovery',
        outcome: 'succeeded',
        acceptedCount: 0,
        details: { preservedCount: preservedQuestions.length, remainingCount: 0 }
      });
      return { job: finished, preservedQuestions, newlyGeneratedQuestions: [] };
    }

    const grounding = await this.textbookProvider.retrieveApprovedTextbookPackage(actor.tenant, {
      subjectReferenceId: job.subjectReferenceId,
      classGradeName: job.classGradeName,
      curriculumVersionId: job.curriculumVersionId,
      topicReferenceIds: job.topicReferenceIds
    });

    const loopResult = await this.runGroundedUniqueQuestionLoop({
      actor,
      job,
      grounding,
      specs: [
        {
          questionType: 'objective',
          count: remainingCount,
          marksPerQuestion: 2,
          difficulty: 'Balanced'
        }
      ],
      tier: 'question_bank_practice'
    });

    const newlyGeneratedQuestions = await this.repository.persistGeneratedQuestions(actor.tenant, {
      schoolId: actor.schoolId,
      applicationInstanceId: actor.applicationInstanceId,
      jobId: job.id,
      subjectReferenceId: grounding.subjectId,
      classGradeName: grounding.classGradeName,
      curriculumVersionId: grounding.curriculumVersionId,
      assessmentTier: 'question_bank_practice',
      geminiModel: loopResult.geminiModel,
      promptNonce: loopResult.lastPromptNonce,
      createdBy: actor.userId,
      candidates: loopResult.accepted
    });

    const allIds = [...preservedQuestions.map(q => q.id), ...newlyGeneratedQuestions.map(q => q.id)];
    const completed = await this.repository.updateGenerationJob(actor.tenant, actor.applicationInstanceId, job.id, {
      status: 'awaiting_review',
      completedAt: new Date().toISOString(),
      preservedQuestionIds: allIds,
      resultSummary: {
        ...job.resultSummary,
        questionIds: allIds,
        questionCount: allIds.length,
        resumedFromCheckpoint: true
      }
    });

    await this.repository.recordGenerationHistory(actor.tenant, {
      schoolId: actor.schoolId,
      applicationInstanceId: actor.applicationInstanceId,
      jobId: job.id,
      attemptNumber: job.attemptCount + 1,
      stage: 'recovery',
      outcome: 'succeeded',
      acceptedCount: newlyGeneratedQuestions.length,
      details: { preservedCount: preservedQuestions.length, generatedOnResume: newlyGeneratedQuestions.length }
    });

    return { job: completed, preservedQuestions, newlyGeneratedQuestions };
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
