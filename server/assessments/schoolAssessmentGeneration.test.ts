import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import http from 'node:http';
import type {
  AssessmentGenerationJobDto,
  AssessmentUniquenessTier,
  ConfidentialAnswerKeyDto,
  ConfidentialMarkingSchemeEntryDto,
  GeneratedAssessmentQuestionDto,
  PublishedExamSnapshotDto,
  SchoolAiUsageSummaryDto,
  SchoolAssessmentCategory,
  SchoolExamConfigurationDto,
  StudentSafeSnapshotQuestionDto
} from '../../packages/shared-types/src/assessmentGeneration';
import type { VerifiedTenantPrincipal as TenantPrincipal } from '../db/tenantContext';
import {
  PostgresSchoolAssessmentRepository,
  type SchoolAssessmentRepositoryContract
} from './assessmentRepository';
import { SchoolAssessmentGenerationService } from './assessmentGenerationService';
import {
  SchoolAssessmentError,
  type CandidateGeneratedQuestion,
  type StoredAnonymizedAssessmentFingerprint,
  type StoredAnonymizedQuestionFingerprint,
  type TextbookGroundingPackage,
  type VerifiedAssessmentActor
} from './assessmentTypes';
import type { TextbookGroundingProvider, TextbookRetrievalQuery } from './centralTextbookRetrievalAdapter';
import { GeminiAssessmentClient, type GeminiAssessmentTransport } from './geminiAssessmentClient';
import { validateGeneratedQuestionCandidate, evaluateSafeArithmeticExpression } from './questionValidator';
import {
  buildQuestionFingerprint,
  computeCentroidVector,
  evaluateQuestionUniqueness,
  sha256Hex
} from './uniquenessEngine';
import { createSchoolAssessmentRouter } from './routes';

// =============================================================================
// PostgreSQL-Semantics Test Harness (Enforces Tenant RLS, Immutability Triggers,
// Privacy-Preserving Anonymized Fingerprint Lookups, and Persistence Across Restarts)
// =============================================================================

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const SCHOOL_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const INSTANCE_A = '10101010-1010-4010-8010-101010101010';

const TENANT_B = '22222222-2222-4222-8222-222222222222';
const SCHOOL_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const INSTANCE_B = '20202020-2020-4020-8020-202020202020';

function makeActor(
  tenantId: string,
  schoolId: string,
  instanceId: string,
  userId: string,
  role: string,
  permissions: string[]
): VerifiedAssessmentActor {
  return {
    tenant: {
      tenantId,
      subject: userId,
      userId,
      role,
      applicationInstanceId: instanceId,
      authSource: 'tenant_jwt'
    } as unknown as TenantPrincipal,
    schoolId,
    applicationInstanceId: instanceId,
    userId,
    role,
    permissions: new Set(permissions)
  };
}

const ALL_STAFF_PERMS = [
  'assessments.generate',
  'assessments.read',
  'assessments.review',
  'assessments.publish',
  'assessments.marking_scheme.read',
  'assessments.usage.read',
  'question_bank.manage',
  'question_bank.read'
];

const JSS2_MATH_TEXTBOOK: TextbookGroundingPackage = {
  curriculumVersionId: 'NERDC-9YEAR-BASIC-2024',
  educationLevel: 'junior_secondary',
  subjectId: 'nerdc-mathematics',
  subjectName: 'General Mathematics',
  classGradeName: 'JSS 2',
  textbookId: 'tb-jss2-math-2024',
  textbookTitle: 'NERDC Approved New General Mathematics for JSS 2',
  textbookVersion: '2.1.0',
  publicationStatus: 'published',
  editorialApprovalStatus: 'approved',
  chapters: [
    {
      chapterId: 'ch-jss2-math-algebra',
      chapterNumber: 3,
      title: 'Simple Linear Equations and Word Problems',
      summary: 'Forming and solving single-variable linear equations and applying them to everyday commerce and geometry.',
      topicIds: ['topic-jss2-linear-eq'],
      learningObjectiveIds: ['lo-jss2-solve-linear', 'lo-jss2-model-word'],
      sections: [
        {
          sectionId: 'sec-jss2-linear-balance',
          sectionNumber: 1,
          title: 'Balancing Linear Equations',
          contentMarkdown:
            'A linear equation contains a variable raised to the first power. Perform identical inverse operations on both sides to isolate the unknown.',
          examples: [{ problem: 'Solve 3x - 5 = 16', solution: '3x = 21, x = 7' }],
          workedSolutions: [],
          practicalActivities: ['Measure perimeter strips to model unknown side lengths.'],
          keyVocabulary: ['linear equation', 'coefficient', 'inverse operation'],
          commonMisconceptions: ['Adding instead of subtracting when transposing terms']
        }
      ]
    }
  ],
  topics: [{ id: 'topic-jss2-linear-eq', title: 'Simple Linear Equations', term: 'First Term' }],
  learningObjectives: [
    {
      id: 'lo-jss2-solve-linear',
      topicId: 'topic-jss2-linear-eq',
      description: 'Solve one-variable linear equations accurately using inverse operations.',
      bloomLevel: 'Applying'
    },
    {
      id: 'lo-jss2-model-word',
      topicId: 'topic-jss2-linear-eq',
      description: 'Formulate and solve linear equations from real-world Nigerian trade and measurement problems.',
      bloomLevel: 'Analyzing'
    }
  ],
  assessmentStandards: ['NERDC Basic Education Mathematics Standard 2.3'],
  retrievedAt: '2026-11-30T00:00:00.000Z'
};

class ControlledTextbookProvider implements TextbookGroundingProvider {
  public callCount = 0;

  async retrieveApprovedTextbookPackage(
    _principal: TenantPrincipal,
    query: TextbookRetrievalQuery
  ): Promise<TextbookGroundingPackage> {
    this.callCount += 1;
    const subj = query.subjectReferenceId.toLowerCase();
    const cls = query.classGradeName.toLowerCase();
    if ((subj.includes('math') || subj === 'nerdc-mathematics') && cls === 'jss 2') {
      if (query.topicReferenceIds && query.topicReferenceIds.some(t => t.toLowerCase().includes('quantum'))) {
        throw new SchoolAssessmentError(
          'INSUFFICIENT_APPROVED_TEXTBOOK_CONTENT',
          'Approved textbook has no published chapter covering topic "quantum".',
          422,
          { missingRequirements: ['Published chapter covering quantum'] }
        );
      }
      return JSS2_MATH_TEXTBOOK;
    }
    throw new SchoolAssessmentError(
      'INSUFFICIENT_APPROVED_TEXTBOOK_CONTENT',
      `No approved and published central textbook was found for "${query.subjectReferenceId}" (${query.classGradeName}).`,
      422,
      { missingRequirements: [`Published textbook for ${query.subjectReferenceId} (${query.classGradeName})`] }
    );
  }
}

interface DurableStoreState {
  jobs: Map<string, AssessmentGenerationJobDto>;
  questions: Map<string, GeneratedAssessmentQuestionDto>;
  questionVersions: Array<{ questionId: string; version: number; stem: string }>;
  exams: Map<string, SchoolExamConfigurationDto>;
  snapshots: Map<string, PublishedExamSnapshotDto>;
  exposures: Array<{
    tenantId: string;
    questionId: string;
    examId: string;
    exposureKind: string;
    authorizedReuseReason: string | null;
  }>;
  usage: Array<{
    tenantId: string;
    schoolId: string;
    applicationInstanceId: string;
    geminiModel: string;
    promptTokens: number;
    candidatesTokens: number;
    totalTokens: number;
    estimatedCostUsd: number | null;
  }>;
  platformQuestionFingerprints: Array<{
    tenantId: string;
    subjectReferenceId: string;
    classGradeName: string;
    topicReferenceId: string;
    assessmentTier: AssessmentUniquenessTier;
    canonicalHash: string;
    skeletonHash: string;
    shingleHashes: string[];
    semanticVector: number[];
    embeddingModel: string;
  }>;
  platformAssessmentFingerprints: Array<{
    tenantId: string;
    subjectReferenceId: string;
    classGradeName: string;
    assessmentCategory: SchoolAssessmentCategory;
    questionHashes: string[];
    skeletonHashes: string[];
    topicDistribution: Record<string, number>;
    centroidVector: number[];
    compositionSha256: string;
  }>;
}

function createEmptyDurableState(): DurableStoreState {
  return {
    jobs: new Map(),
    questions: new Map(),
    questionVersions: [],
    exams: new Map(),
    snapshots: new Map(),
    exposures: [],
    usage: [],
    platformQuestionFingerprints: [],
    platformAssessmentFingerprints: []
  };
}

class TenantIsolatedAssessmentRepository implements SchoolAssessmentRepositoryContract {
  constructor(public readonly state: DurableStoreState = createEmptyDurableState()) {}

  async resolveSchoolIdForInstance(principal: TenantPrincipal, instanceId: string): Promise<string> {
    if (principal.tenantId === TENANT_A && instanceId === INSTANCE_A) return SCHOOL_A;
    if (principal.tenantId === TENANT_B && instanceId === INSTANCE_B) return SCHOOL_B;
    throw new SchoolAssessmentError('NOT_FOUND', 'School instance not found for verified tenant.', 404);
  }

  async findJobByIdempotencyKey(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    idempotencyKey: string
  ): Promise<AssessmentGenerationJobDto | null> {
    for (const job of this.state.jobs.values()) {
      if (
        job.tenantId === principal.tenantId &&
        job.applicationInstanceId === applicationInstanceId &&
        job.idempotencyKey === idempotencyKey
      ) {
        return { ...job };
      }
    }
    return null;
  }

  async createGenerationJob(
    principal: TenantPrincipal,
    input: Parameters<SchoolAssessmentRepositoryContract['createGenerationJob']>[1]
  ): Promise<AssessmentGenerationJobDto> {
    const now = new Date().toISOString();
    const job: AssessmentGenerationJobDto = {
      id: crypto.randomUUID(),
      tenantId: principal.tenantId,
      schoolId: input.schoolId,
      applicationInstanceId: input.applicationInstanceId,
      idempotencyKey: input.idempotencyKey || null,
      correlationId: input.correlationId,
      jobKind: input.jobKind,
      status: 'queued',
      subjectReferenceId: input.subjectReferenceId,
      classGradeName: input.classGradeName,
      curriculumVersionId: input.curriculumVersionId,
      topicReferenceIds: [...input.topicReferenceIds],
      textbookSourceIds: [],
      geminiModel: null,
      attemptCount: 0,
      maxAttempts: input.maxAttempts,
      duplicateRejectionsCount: 0,
      validationRejectionsCount: 0,
      promptTokens: 0,
      candidatesTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: null,
      errorCode: null,
      errorMessage: null,
      resultSummary: {},
      requestedBy: input.requestedBy,
      requestedByRole: input.requestedByRole,
      startedAt: null,
      completedAt: null,
      createdAt: now,
      updatedAt: now
    };
    this.state.jobs.set(job.id, job);
    return { ...job };
  }

  async updateGenerationJob(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    jobId: string,
    patch: Parameters<SchoolAssessmentRepositoryContract['updateGenerationJob']>[3]
  ): Promise<AssessmentGenerationJobDto> {
    const existing = this.state.jobs.get(jobId);
    if (!existing || existing.tenantId !== principal.tenantId || existing.applicationInstanceId !== applicationInstanceId) {
      throw new SchoolAssessmentError('NOT_FOUND', 'Job not found.', 404);
    }
    const updated: AssessmentGenerationJobDto = {
      ...existing,
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.textbookSourceIds !== undefined ? { textbookSourceIds: patch.textbookSourceIds } : {}),
      ...(patch.resultSummary !== undefined ? { resultSummary: patch.resultSummary } : {}),
      ...(patch.geminiModel !== undefined ? { geminiModel: patch.geminiModel } : {}),
      ...(patch.attemptCount !== undefined ? { attemptCount: patch.attemptCount } : {}),
      ...(patch.duplicateRejectionsCount !== undefined ? { duplicateRejectionsCount: patch.duplicateRejectionsCount } : {}),
      ...(patch.validationRejectionsCount !== undefined ? { validationRejectionsCount: patch.validationRejectionsCount } : {}),
      ...(patch.promptTokens !== undefined ? { promptTokens: patch.promptTokens } : {}),
      ...(patch.candidatesTokens !== undefined ? { candidatesTokens: patch.candidatesTokens } : {}),
      ...(patch.totalTokens !== undefined ? { totalTokens: patch.totalTokens } : {}),
      ...(patch.estimatedCostUsd !== undefined ? { estimatedCostUsd: patch.estimatedCostUsd } : {}),
      ...(patch.errorCode !== undefined ? { errorCode: patch.errorCode } : {}),
      ...(patch.errorMessage !== undefined ? { errorMessage: patch.errorMessage } : {}),
      ...(patch.startedAt !== undefined ? { startedAt: patch.startedAt } : {}),
      ...(patch.completedAt !== undefined ? { completedAt: patch.completedAt } : {}),
      updatedAt: new Date().toISOString()
    };
    this.state.jobs.set(jobId, updated);
    return { ...updated };
  }

  async recordGenerationHistory(): Promise<void> {
    // Recorded durably in production Postgres; tracked via job counters in harness
  }

  async getGenerationJob(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    jobId: string
  ): Promise<AssessmentGenerationJobDto | null> {
    const j = this.state.jobs.get(jobId);
    if (!j || j.tenantId !== principal.tenantId || j.applicationInstanceId !== applicationInstanceId) {
      return null;
    }
    return { ...j };
  }

  async listGenerationJobs(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    limit = 40
  ): Promise<AssessmentGenerationJobDto[]> {
    return Array.from(this.state.jobs.values())
      .filter(j => j.tenantId === principal.tenantId && j.applicationInstanceId === applicationInstanceId)
      .slice(0, limit);
  }

  async cancelGenerationJob(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    jobId: string,
    actorUserId: string
  ): Promise<AssessmentGenerationJobDto> {
    const j = this.state.jobs.get(jobId);
    if (!j || j.tenantId !== principal.tenantId || j.applicationInstanceId !== applicationInstanceId) {
      throw new SchoolAssessmentError('CONFLICT', 'Job not found or already completed.', 409);
    }
    j.status = 'cancelled';
    j.errorCode = 'JOB_CANCELLED';
    j.errorMessage = `Cancelled by ${actorUserId}`;
    return { ...j };
  }

  async recoverInterruptedJobs(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    staleBeforeIso: string
  ): Promise<AssessmentGenerationJobDto[]> {
    const cutoffMs = new Date(staleBeforeIso).getTime();
    const recovered: AssessmentGenerationJobDto[] = [];
    for (const j of this.state.jobs.values()) {
      if (
        j.tenantId === principal.tenantId &&
        j.applicationInstanceId === applicationInstanceId &&
        ['queued', 'running', 'validating', 'deduplicating'].includes(j.status) &&
        new Date(j.updatedAt).getTime() < cutoffMs
      ) {
        j.status = 'failed';
        j.errorCode = 'JOB_INTERRUPTED_ON_RESTART';
        j.errorMessage = 'Generation job was interrupted during a server restart and safely marked for retry.';
        recovered.push({ ...j });
      }
    }
    return recovered;
  }

  async fetchAnonymizedQuestionFingerprints(
    principal: TenantPrincipal,
    subjectReferenceId: string,
    classGradeName: string,
    topicReferenceId?: string
  ): Promise<StoredAnonymizedQuestionFingerprint[]> {
    // Strictly returns ONLY anonymized fingerprints + isSameTenant boolean (NEVER other school's ID or text)
    return this.state.platformQuestionFingerprints
      .filter(
        r =>
          r.subjectReferenceId.toLowerCase() === subjectReferenceId.toLowerCase() &&
          r.classGradeName.toLowerCase() === classGradeName.toLowerCase() &&
          (!topicReferenceId || r.topicReferenceId.toLowerCase() === topicReferenceId.toLowerCase())
      )
      .map(r => ({
        isSameTenant: r.tenantId === principal.tenantId,
        assessmentTier: r.assessmentTier,
        canonicalHash: r.canonicalHash,
        skeletonHash: r.skeletonHash,
        shingleHashes: [...r.shingleHashes],
        semanticVector: [...r.semanticVector],
        embeddingModel: r.embeddingModel
      }));
  }

  async fetchAnonymizedAssessmentFingerprints(
    principal: TenantPrincipal,
    subjectReferenceId: string,
    classGradeName: string,
    assessmentCategory?: SchoolAssessmentCategory
  ): Promise<StoredAnonymizedAssessmentFingerprint[]> {
    return this.state.platformAssessmentFingerprints
      .filter(
        r =>
          r.subjectReferenceId.toLowerCase() === subjectReferenceId.toLowerCase() &&
          r.classGradeName.toLowerCase() === classGradeName.toLowerCase() &&
          (!assessmentCategory || r.assessmentCategory === assessmentCategory)
      )
      .map(r => ({
        isSameTenant: r.tenantId === principal.tenantId,
        assessmentCategory: r.assessmentCategory,
        questionHashes: [...r.questionHashes],
        skeletonHashes: [...r.skeletonHashes],
        topicDistribution: { ...r.topicDistribution },
        centroidVector: [...r.centroidVector],
        compositionSha256: r.compositionSha256
      }));
  }

  async persistGeneratedQuestions(
    principal: TenantPrincipal,
    input: Parameters<SchoolAssessmentRepositoryContract['persistGeneratedQuestions']>[1]
  ): Promise<GeneratedAssessmentQuestionDto[]> {
    const now = new Date().toISOString();
    const savedList: GeneratedAssessmentQuestionDto[] = [];

    for (const c of input.candidates) {
      const id = crypto.randomUUID();
      const q: GeneratedAssessmentQuestionDto = {
        id,
        tenantId: principal.tenantId,
        schoolId: input.schoolId,
        applicationInstanceId: input.applicationInstanceId,
        subjectReferenceId: input.subjectReferenceId,
        classGradeName: input.classGradeName,
        curriculumVersionId: input.curriculumVersionId,
        topicReferenceId: c.topicId,
        learningObjectiveIds: [...c.learningObjectiveIds],
        questionType: c.questionType,
        stem: c.stem,
        options: c.normalizedOptions,
        correctAnswer: c.normalizedCorrectAnswer,
        explanation: c.explanation,
        markingRubric: c.normalizedRubric,
        marks: c.marks,
        difficulty: c.difficulty,
        cognitiveDemand: c.cognitiveDemand,
        sourceType: 'ai_practice',
        sourceReference: `Textbook: ${c.groundingRef.textbookTitle}`,
        provenanceOrigin: 'gemini_textbook_grounded',
        textbookId: c.groundingRef.textbookId,
        textbookTitle: c.groundingRef.textbookTitle,
        textbookVersion: c.groundingRef.textbookVersion,
        chapterId: c.groundingRef.chapterId,
        chapterTitle: c.groundingRef.chapterTitle,
        sectionId: c.groundingRef.sectionId,
        sectionTitle: c.groundingRef.sectionTitle,
        canonicalStemHash: c.fingerprint.canonicalHash,
        skeletonHash: c.fingerprint.skeletonHash,
        geminiModel: input.geminiModel,
        generationJobId: input.jobId,
        version: 1,
        reviewStatus: 'pending_review',
        reviewerId: null,
        approvalTimestamp: null,
        exposureCount: 0,
        createdBy: input.createdBy,
        createdAt: now,
        updatedAt: now
      };
      this.state.questions.set(id, q);
      this.state.questionVersions.push({ questionId: id, version: 1, stem: q.stem });
      this.state.platformQuestionFingerprints.push({
        tenantId: principal.tenantId,
        subjectReferenceId: input.subjectReferenceId,
        classGradeName: input.classGradeName,
        topicReferenceId: c.topicId,
        assessmentTier: input.assessmentTier,
        canonicalHash: c.fingerprint.canonicalHash,
        skeletonHash: c.fingerprint.skeletonHash,
        shingleHashes: c.fingerprint.shingleHashes,
        semanticVector: c.fingerprint.semanticVector,
        embeddingModel: c.fingerprint.embeddingModel
      });
      savedList.push({ ...q });
    }
    return savedList;
  }

  async getQuestionsByIds(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    questionIds: string[]
  ): Promise<GeneratedAssessmentQuestionDto[]> {
    return questionIds
      .map(id => this.state.questions.get(id))
      .filter(
        (q): q is GeneratedAssessmentQuestionDto =>
          Boolean(q && q.tenantId === principal.tenantId && q.applicationInstanceId === applicationInstanceId)
      )
      .map(q => ({ ...q }));
  }

  async updateQuestionContent(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    questionId: string,
    patch: Parameters<SchoolAssessmentRepositoryContract['updateQuestionContent']>[3]
  ): Promise<GeneratedAssessmentQuestionDto> {
    const existing = this.state.questions.get(questionId);
    if (!existing || existing.tenantId !== principal.tenantId || existing.applicationInstanceId !== applicationInstanceId) {
      throw new SchoolAssessmentError('NOT_FOUND', 'Question not found for this school.', 404);
    }
    const updated: GeneratedAssessmentQuestionDto = {
      ...existing,
      stem: patch.stem !== undefined ? patch.stem : existing.stem,
      correctAnswer: patch.correctAnswer !== undefined ? patch.correctAnswer : existing.correctAnswer,
      explanation: patch.explanation !== undefined ? patch.explanation : existing.explanation,
      marks: patch.marks !== undefined ? patch.marks : existing.marks,
      version: existing.version + 1,
      reviewStatus: 'pending_review',
      updatedAt: new Date().toISOString()
    };
    this.state.questions.set(questionId, updated);
    this.state.questionVersions.push({ questionId, version: updated.version, stem: updated.stem });
    return { ...updated };
  }

  async createSchoolExamConfiguration(
    principal: TenantPrincipal,
    input: Parameters<SchoolAssessmentRepositoryContract['createSchoolExamConfiguration']>[1]
  ): Promise<SchoolExamConfigurationDto> {
    const now = new Date().toISOString();
    const qHashes = input.questionFingerprints.map(f => f.canonicalHash).sort();
    const sHashes = input.questionFingerprints.map(f => f.skeletonHash).sort();
    const compositionSha = sha256Hex(qHashes.join('|'));
    const exam: SchoolExamConfigurationDto = {
      id: crypto.randomUUID(),
      tenantId: principal.tenantId,
      schoolId: input.schoolId,
      applicationInstanceId: input.applicationInstanceId,
      blueprintId: null,
      examCode: `EXM-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
      title: input.title,
      assessmentCategory: input.assessmentCategory,
      examBodyStandard: input.examBodyStandard || null,
      subjectReferenceId: input.subjectReferenceId,
      classGradeName: input.classGradeName,
      term: input.term,
      academicSession: input.academicSession,
      curriculumVersionId: input.curriculumVersionId,
      durationMinutes: input.durationMinutes,
      totalMarks: input.totalMarks,
      instructions: [...input.instructions],
      selectedQuestionIds: input.selectedQuestions.map(q => q.id),
      generationHash: compositionSha,
      isLocked: false,
      authorizedByPrincipal: false,
      authorizedBy: null,
      authorizedAt: null,
      markingSchemeUnlocked: false,
      publicationStatus: 'pending_review',
      activeSnapshotId: null,
      generationJobId: input.jobId,
      revisionNumber: input.revisionNumber || 1,
      parentExamId: input.parentExamId || null,
      textbookReferences: [...input.textbookReferences],
      createdBy: input.createdBy,
      createdAt: now,
      updatedAt: now
    };
    this.state.exams.set(exam.id, exam);

    const reuseSet = new Set(input.authorizedReuseQuestionIds || []);
    for (const q of input.selectedQuestions) {
      const storedQ = this.state.questions.get(q.id);
      if (storedQ && storedQ.tenantId === principal.tenantId) {
        storedQ.exposureCount += 1;
      }
      this.state.exposures.push({
        tenantId: principal.tenantId,
        questionId: q.id,
        examId: exam.id,
        exposureKind: reuseSet.has(q.id) ? 'authorized_reuse' : 'reserved',
        authorizedReuseReason: reuseSet.has(q.id) ? input.authorizedReuseReason || 'Authorized reuse' : null
      });
    }

    const topicDist: Record<string, number> = {};
    for (const q of input.selectedQuestions) {
      topicDist[q.topicReferenceId] = (topicDist[q.topicReferenceId] || 0) + 1;
    }

    this.state.platformAssessmentFingerprints.push({
      tenantId: principal.tenantId,
      subjectReferenceId: input.subjectReferenceId,
      classGradeName: input.classGradeName,
      assessmentCategory: input.assessmentCategory,
      questionHashes: qHashes,
      skeletonHashes: sHashes,
      topicDistribution: topicDist,
      centroidVector: computeCentroidVector(input.questionFingerprints.map(f => f.semanticVector)),
      compositionSha256: compositionSha
    });

    return { ...exam };
  }

  async getSchoolExamConfiguration(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    examId: string
  ): Promise<SchoolExamConfigurationDto | null> {
    const e = this.state.exams.get(examId);
    if (!e || e.tenantId !== principal.tenantId || e.applicationInstanceId !== applicationInstanceId) {
      return null;
    }
    return { ...e };
  }

  async listSchoolExamConfigurations(
    principal: TenantPrincipal,
    applicationInstanceId: string
  ): Promise<SchoolExamConfigurationDto[]> {
    return Array.from(this.state.exams.values()).filter(
      e => e.tenantId === principal.tenantId && e.applicationInstanceId === applicationInstanceId
    );
  }

  approveQuestion(questionId: string, reviewerId = 'hod-reviewer'): void {
    const q = this.state.questions.get(questionId);
    if (q) {
      q.reviewStatus = 'approved';
      q.reviewerId = reviewerId;
      q.approvalTimestamp = new Date().toISOString();
    }
  }

  async reviewSchoolExam(
    principal: TenantPrincipal,
    input: Parameters<SchoolAssessmentRepositoryContract['reviewSchoolExam']>[1]
  ): Promise<SchoolExamConfigurationDto> {
    const e = this.state.exams.get(input.examId);
    if (!e || e.tenantId !== principal.tenantId || e.applicationInstanceId !== input.applicationInstanceId) {
      throw new SchoolAssessmentError('NOT_FOUND', 'Exam not found.', 404);
    }
    if (e.publicationStatus === 'published') {
      throw new SchoolAssessmentError('IMMUTABLE_SNAPSHOT_VIOLATION', 'Published exam is immutable.', 409);
    }
    if (input.decision === 'approved') {
      const qs = await this.getQuestionsByIds(principal, input.applicationInstanceId, e.selectedQuestionIds);
      const unapproved = qs.filter(q => q.reviewStatus !== 'approved');
      if (qs.length !== e.selectedQuestionIds.length || unapproved.length > 0) {
        throw new SchoolAssessmentError(
          'UNAPPROVED_QUESTIONS_BLOCKED',
          'Cannot approve examination because one or more questions are not approved.',
          422,
          { unapprovedQuestionIds: unapproved.map(q => q.id) }
        );
      }
    }
    e.publicationStatus = input.decision === 'approved' ? 'approved' : 'draft';
    if (input.decision === 'approved') {
      e.authorizedByPrincipal = true;
      e.authorizedBy = input.reviewerId;
      e.authorizedAt = new Date().toISOString();
    }
    return { ...e };
  }

  async publishImmutableExamSnapshot(
    principal: TenantPrincipal,
    input: Parameters<SchoolAssessmentRepositoryContract['publishImmutableExamSnapshot']>[1]
  ): Promise<PublishedExamSnapshotDto> {
    const e = this.state.exams.get(input.examId);
    if (!e || e.tenantId !== principal.tenantId || e.applicationInstanceId !== input.applicationInstanceId) {
      throw new SchoolAssessmentError('NOT_FOUND', 'Exam not found.', 404);
    }
    if (e.publicationStatus === 'published') {
      throw new SchoolAssessmentError('IMMUTABLE_SNAPSHOT_VIOLATION', 'Exam snapshot is already published and immutable.', 409);
    }
    if (e.publicationStatus !== 'approved') {
      throw new SchoolAssessmentError('CONFLICT', 'Exam must be approved before publication.', 409);
    }

    const qs = await this.getQuestionsByIds(principal, input.applicationInstanceId, e.selectedQuestionIds);
    const unapproved = qs.filter(q => q.reviewStatus !== 'approved');
    if (qs.length !== e.selectedQuestionIds.length || unapproved.length > 0) {
      throw new SchoolAssessmentError(
        'UNAPPROVED_QUESTIONS_BLOCKED',
        'Cannot publish examination snapshot because one or more questions are not approved.',
        422,
        { unapprovedQuestionIds: unapproved.map(q => q.id) }
      );
    }
    const studentQuestions: StudentSafeSnapshotQuestionDto[] = qs.map((q, idx) => ({
      questionNumber: idx + 1,
      section: q.questionType === 'objective' ? 'Section A (Objective)' : 'Section B (Theory)',
      questionId: q.id,
      questionVersion: q.version,
      questionType: q.questionType,
      stem: q.stem,
      options: q.options ? q.options.map(o => ({ ...o })) : null,
      marks: q.marks,
      difficulty: q.difficulty,
      topicReferenceId: q.topicReferenceId
    }));
    const answerKeys: ConfidentialAnswerKeyDto[] = qs.map((q, idx) => ({
      questionNumber: idx + 1,
      questionId: q.id,
      questionVersion: q.version,
      correctAnswer: q.correctAnswer,
      explanation: q.explanation,
      marks: q.marks
    }));
    const markingSchemes: ConfidentialMarkingSchemeEntryDto[] = qs.map((q, idx) => ({
      questionNumber: idx + 1,
      questionId: q.id,
      section: studentQuestions[idx].section,
      totalMarks: q.marks,
      modelAnswer: q.explanation,
      stepBreakdown: q.markingRubric || [{ stepDescription: q.correctAnswer, marksAwarded: q.marks }],
      partialCreditRules: 'Award marks per step'
    }));

    const snapshotSha256 = sha256Hex(JSON.stringify({ examId: e.id, studentQuestions, answerKeys, markingSchemes }));
    const snapshot: PublishedExamSnapshotDto = {
      id: crypto.randomUUID(),
      tenantId: principal.tenantId,
      schoolId: input.schoolId,
      applicationInstanceId: input.applicationInstanceId,
      examConfigurationId: e.id,
      snapshotVersion: 1,
      publicationStatus: 'published',
      examCode: e.examCode,
      title: e.title,
      assessmentCategory: e.assessmentCategory,
      examBodyStandard: e.examBodyStandard,
      subjectReferenceId: e.subjectReferenceId,
      classGradeName: e.classGradeName,
      term: e.term,
      academicSession: e.academicSession,
      curriculumVersionId: e.curriculumVersionId,
      durationMinutes: e.durationMinutes,
      totalMarks: e.totalMarks,
      instructions: [...e.instructions],
      studentQuestions,
      answerKeys,
      markingSchemes,
      textbookReferences: [...e.textbookReferences],
      modelProvenance: { curriculumVersionId: e.curriculumVersionId },
      approvalHistory: [
        {
          decision: 'published',
          reviewerId: input.publishedBy,
          reviewerRole: input.publishedByRole,
          notes: input.notes || 'Published',
          timestamp: new Date().toISOString()
        }
      ],
      snapshotSha256,
      publishedBy: input.publishedBy,
      publishedByRole: input.publishedByRole,
      publishedAt: new Date().toISOString()
    };

    // Deep-freeze immutable snapshot copy in store
    this.state.snapshots.set(e.id, JSON.parse(JSON.stringify(snapshot)));
    e.publicationStatus = 'published';
    e.isLocked = true;
    e.activeSnapshotId = snapshot.id;
    return JSON.parse(JSON.stringify(snapshot));
  }

  async getPublishedExamSnapshot(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    examId: string,
    options: { includeConfidentialKeys: boolean }
  ): Promise<PublishedExamSnapshotDto | null> {
    const snap = this.state.snapshots.get(examId);
    if (!snap || snap.tenantId !== principal.tenantId || snap.applicationInstanceId !== applicationInstanceId) {
      return null;
    }
    const clone: PublishedExamSnapshotDto = JSON.parse(JSON.stringify(snap));
    if (!options.includeConfidentialKeys) {
      delete clone.answerKeys;
      delete clone.markingSchemes;
    }
    return clone;
  }

  async recordAiUsage(
    principal: TenantPrincipal,
    input: Parameters<SchoolAssessmentRepositoryContract['recordAiUsage']>[1]
  ): Promise<void> {
    this.state.usage.push({
      tenantId: principal.tenantId,
      schoolId: input.schoolId,
      applicationInstanceId: input.applicationInstanceId,
      geminiModel: input.geminiModel,
      promptTokens: input.promptTokens,
      candidatesTokens: input.candidatesTokens,
      totalTokens: input.totalTokens,
      estimatedCostUsd: input.estimatedCostUsd
    });
  }

  async getSchoolAiUsageSummary(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    schoolId: string
  ): Promise<SchoolAiUsageSummaryDto> {
    const rows = this.state.usage.filter(
      u => u.tenantId === principal.tenantId && u.applicationInstanceId === applicationInstanceId
    );
    const jobs = Array.from(this.state.jobs.values()).filter(
      j => j.tenantId === principal.tenantId && j.applicationInstanceId === applicationInstanceId
    );
    return {
      tenantId: principal.tenantId,
      schoolId,
      applicationInstanceId,
      totalJobs: jobs.length,
      completedJobs: jobs.filter(j => j.status === 'awaiting_review' || j.status === 'completed').length,
      failedJobs: jobs.filter(j => j.status === 'failed').length,
      totalPromptTokens: rows.reduce((s, r) => s + r.promptTokens, 0),
      totalCandidatesTokens: rows.reduce((s, r) => s + r.candidatesTokens, 0),
      totalTokens: rows.reduce((s, r) => s + r.totalTokens, 0),
      totalEstimatedCostUsd: Number(rows.reduce((s, r) => s + (r.estimatedCostUsd || 0), 0).toFixed(6)),
      totalDuplicateRejections: jobs.reduce((s, j) => s + j.duplicateRejectionsCount, 0),
      byModel: [
        {
          geminiModel: rows[0]?.geminiModel || 'gemini-4-hydrogen',
          totalTokens: rows.reduce((s, r) => s + r.totalTokens, 0),
          requestCount: rows.length
        }
      ]
    };
  }
}

function makeScenarioTransport(
  responder: (callIndex: number, prompt: string) => CandidateGeneratedQuestion[]
): { transport: GeminiAssessmentTransport; promptsSeen: string[] } {
  let calls = 0;
  const promptsSeen: string[] = [];
  const transport: GeminiAssessmentTransport = {
    async generateQuestionsJson({ userPrompt }) {
      calls += 1;
      promptsSeen.push(userPrompt);
      const questions = responder(calls, userPrompt);
      return {
        rawText: JSON.stringify({
          instructions: ['Answer all questions clearly.', 'Show full mathematical working.'],
          questions
        }),
        promptTokens: 420,
        candidatesTokens: 280,
        totalTokens: 700
      };
    }
  };
  return { transport, promptsSeen };
}

function makeObjectiveCandidate(
  stem: string,
  options: Array<{ key: string; text: string }>,
  correctAnswer: string,
  verificationExpression?: string,
  expectedNumericAnswer?: number
): CandidateGeneratedQuestion {
  return {
    stem,
    questionType: 'objective',
    topicId: 'topic-jss2-linear-eq',
    chapterId: 'ch-jss2-math-algebra',
    sectionId: 'sec-jss2-linear-balance',
    learningObjectiveIds: ['lo-jss2-solve-linear'],
    options,
    correctAnswer,
    explanation: `Apply inverse operations as explained in Balancing Linear Equations to obtain option ${correctAnswer}.`,
    marks: 2,
    difficulty: 'Medium',
    cognitiveDemand: 'Applying',
    verificationExpression: verificationExpression || null,
    expectedNumericAnswer: expectedNumericAnswer ?? null
  };
}

function makeTheoryCandidate(
  stem: string,
  marks: number,
  rubric: Array<{ stepDescription: string; marksAwarded: number }>
): CandidateGeneratedQuestion {
  return {
    stem,
    questionType: 'theory',
    topicId: 'topic-jss2-linear-eq',
    chapterId: 'ch-jss2-math-algebra',
    sectionId: 'sec-jss2-linear-balance',
    learningObjectiveIds: ['lo-jss2-model-word'],
    options: null,
    correctAnswer: 'Formulate the equation, isolate the unknown variable, and verify the solution.',
    explanation: 'Detailed step-by-step algebraic solution grounded in Chapter 3 Section 1.',
    markingRubric: rubric,
    marks,
    difficulty: 'Hard',
    cognitiveDemand: 'Analyzing'
  };
}

// =============================================================================
// TEST 1 — Two-School Independence (Mathematics JSS 2)
// =============================================================================
test('Test 1: Two schools studying the same JSS 2 Mathematics textbook receive distinct, isolated question sets and examinations', async () => {
  const repo = new TenantIsolatedAssessmentRepository();
  const textbookProvider = new ControlledTextbookProvider();
  const { transport } = makeScenarioTransport(callIdx => {
    if (callIdx === 1) {
      return [
        makeObjectiveCandidate(
          'A Kaduna cassava farmer sells baskets of tubers at 4x - 8 = 20 thousand naira. Calculate the unit factor x.',
          [
            { key: 'A', text: '5' },
            { key: 'B', text: '7' },
            { key: 'C', text: '9' },
            { key: 'D', text: '12' }
          ],
          'B',
          '(20 + 8) / 4',
          7
        ),
        makeTheoryCandidate(
          'A rectangular school garden in Enugu has a length that exceeds twice its width by 4 metres. If the perimeter is 56 metres, derive a linear equation and find both dimensions.',
          10,
          [
            { stepDescription: 'Express length as 2w + 4 and form perimeter equation 2(w + 2w + 4) = 56', marksAwarded: 4 },
            { stepDescription: 'Simplify to 6w + 8 = 56 and solve w = 8 m', marksAwarded: 4 },
            { stepDescription: 'Compute length = 20 m and state final units', marksAwarded: 2 }
          ]
        )
      ];
    }
    return [
      makeObjectiveCandidate(
        'During a Lagos robotics club workshop, the voltage reading satisfies 5v + 15 = 60 millivolts. Determine v.',
        [
          { key: 'A', text: '6' },
          { key: 'B', text: '9' },
          { key: 'C', text: '11' },
          { key: 'D', text: '15' }
        ],
        'B',
        '(60 - 15) / 5',
        9
      ),
      makeTheoryCandidate(
        'A commercial ferry departing Marina jetty carries three times as many adult passengers as students plus 12 crew members, totaling 96 people on board. Construct a linear equation to determine the number of students and adults.',
        10,
        [
          { stepDescription: 'Define student count s and form equation s + 3s + 12 = 96', marksAwarded: 4 },
          { stepDescription: 'Solve 4s = 84 to obtain s = 21 students', marksAwarded: 4 },
          { stepDescription: 'Calculate adult passengers = 63 and verify total = 96', marksAwarded: 2 }
        ]
      )
    ];
  });

  const geminiClient = new GeminiAssessmentClient(transport, () => ({ GEMINI_API_KEY: 'test-configured-key' }));
  const service = new SchoolAssessmentGenerationService(repo, textbookProvider, geminiClient);

  const actorA = makeActor(TENANT_A, SCHOOL_A, INSTANCE_A, 'teacher-a', 'teacher', ALL_STAFF_PERMS);
  const actorB = makeActor(TENANT_B, SCHOOL_B, INSTANCE_B, 'teacher-b', 'teacher', ALL_STAFF_PERMS);

  const examA = await service.generateSchoolAssessment(actorA, {
    assessmentCategory: 'end_of_term_exam',
    subjectReferenceId: 'General Mathematics',
    classGradeName: 'JSS 2',
    term: 'First Term',
    objectiveCount: 1,
    theoryCount: 1
  });

  const examB = await service.generateSchoolAssessment(actorB, {
    assessmentCategory: 'end_of_term_exam',
    subjectReferenceId: 'General Mathematics',
    classGradeName: 'JSS 2',
    term: 'First Term',
    objectiveCount: 1,
    theoryCount: 1
  });

  assert.equal(examA.exam.tenantId, TENANT_A);
  assert.equal(examA.exam.schoolId, SCHOOL_A);
  assert.equal(examB.exam.tenantId, TENANT_B);
  assert.equal(examB.exam.schoolId, SCHOOL_B);
  assert.equal(examA.textbookGrounding.textbookId, 'tb-jss2-math-2024');
  assert.equal(examB.textbookGrounding.textbookId, 'tb-jss2-math-2024');
  assert.notEqual(examA.exam.generationHash, examB.exam.generationHash);
  assert.equal(examA.questions.every(q => q.reviewStatus === 'pending_review'), true);
  assert.equal(examB.questions.every(q => q.reviewStatus === 'pending_review'), true);

  const hashesA = new Set(examA.questions.map(q => q.canonicalStemHash));
  for (const qB of examB.questions) {
    assert.equal(hashesA.has(qB.canonicalStemHash), false, 'School B must never receive any question owned by School A');
  }
});

// =============================================================================
// TEST 2 — Cross-School Isolation & IDOR / Header-Manipulation Protection
// =============================================================================
test('Test 2: School B cannot read, review, publish, or tamper with School A assessments or headers', async () => {
  const repo = new TenantIsolatedAssessmentRepository();
  const textbookProvider = new ControlledTextbookProvider();
  const { transport } = makeScenarioTransport(() => [
    makeObjectiveCandidate(
      'An Abuja water tanker pumps 6p + 12 = 72 litres per minute. Find the pump rate p.',
      [
        { key: 'A', text: '8' },
        { key: 'B', text: '10' },
        { key: 'C', text: '12' },
        { key: 'D', text: '14' }
      ],
      'B',
      '(72 - 12) / 6',
      10
    )
  ]);

  const geminiClient = new GeminiAssessmentClient(transport, () => ({ GEMINI_API_KEY: 'test-configured-key' }));
  const service = new SchoolAssessmentGenerationService(repo, textbookProvider, geminiClient);
  const actorA = makeActor(TENANT_A, SCHOOL_A, INSTANCE_A, 'principal-a', 'principal', ALL_STAFF_PERMS);
  const actorB = makeActor(TENANT_B, SCHOOL_B, INSTANCE_B, 'principal-b', 'principal', ALL_STAFF_PERMS);

  const generatedA = await service.generateSchoolAssessment(actorA, {
    assessmentCategory: 'mid_term_exam',
    subjectReferenceId: 'General Mathematics',
    classGradeName: 'JSS 2',
    term: 'First Term',
    objectiveCount: 1
  });

  // School B attempts to access School A's exam, job, review, publish, and question edit
  await assert.rejects(() => service.getExam(actorB, generatedA.exam.id), { code: 'NOT_FOUND' });
  await assert.rejects(() => service.getJob(actorB, generatedA.job.id), { code: 'NOT_FOUND' });
  await assert.rejects(
    () => service.reviewExam(actorB, generatedA.exam.id, 'approved', 'Unauthorized cross-school attempt'),
    { code: 'NOT_FOUND' }
  );
  await assert.rejects(
    () => service.editQuestionBankItem(actorB, generatedA.questions[0].id, { stem: 'Tampered stem text here' }),
    { code: 'NOT_FOUND' }
  );

  // Verify HTTP router rejects cross-tenant x-tenant-id header tampering with 403 FORBIDDEN
  const app = express();
  app.use(express.json());
  const mockAuth = {
    activeMembership: (req: Record<string, unknown>, _res: unknown, next: () => void) => {
      req.trustedTenantContext = actorB.tenant;
      req.authorizedPrincipal = {
        userId: actorB.userId,
        tenantId: TENANT_B,
        roles: [actorB.role],
        role: actorB.role,
        permissions: ALL_STAFF_PERMS,
        grants: [
          {
            permissions: ALL_STAFF_PERMS,
            scopes: [{ resourceType: 'application_instance', resourceId: INSTANCE_B }]
          }
        ]
      };
      req.applicationInstanceId = INSTANCE_B;
      next();
    },
    requirePermission: () => (_req: unknown, _res: unknown, next: () => void) => next()
  } as unknown as Parameters<typeof createSchoolAssessmentRouter>[0]['auth'];

  app.use(
    '/api/v1',
    createSchoolAssessmentRouter({
      getPool: () => ({} as unknown as ReturnType<Parameters<typeof createSchoolAssessmentRouter>[0]['getPool']>),
      auth: mockAuth,
      rateLimiter: (_req, _res, next) => next(),
      serviceFactory: () => ({ service, repository: repo })
    })
  );

  const server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, resolve));
  try {
    const port = (server.address() as { port: number }).port;
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/assessments/exams/${generatedA.exam.id}`, {
      headers: {
        'x-tenant-id': TENANT_A, // Attempted cross-tenant header spoofing!
        'x-application-instance-id': INSTANCE_B
      }
    });
    assert.equal(res.status, 403);
    const body = (await res.json()) as { code?: string };
    assert.equal(body.code, 'FORBIDDEN');
  } finally {
    server.close();
  }
});

// =============================================================================
// TEST 3 — Within-School Uniqueness & Explicit Authorized Reuse Audit
// =============================================================================
test('Test 3: Within-school tests avoid duplicate questions unless explicitly authorized for reuse', async () => {
  const repo = new TenantIsolatedAssessmentRepository();
  const textbookProvider = new ControlledTextbookProvider();
  const { transport } = makeScenarioTransport(callIdx => {
    if (callIdx === 1) {
      return [
        makeObjectiveCandidate(
          'A Kano textile merchant marks yardage using 3k + 9 = 33 metres. Determine k.',
          [
            { key: 'A', text: '6' },
            { key: 'B', text: '8' },
            { key: 'C', text: '10' },
            { key: 'D', text: '12' }
          ],
          'B',
          '(33 - 9) / 3',
          8
        )
      ];
    }
    if (callIdx === 2) {
      // Attempt 1 of Test 2 repeats exact Test 1 stem -> must be rejected!
      return [
        makeObjectiveCandidate(
          'A Kano textile merchant marks yardage using 3k + 9 = 33 metres. Determine k.',
          [
            { key: 'A', text: '6' },
            { key: 'B', text: '8' },
            { key: 'C', text: '10' },
            { key: 'D', text: '12' }
          ],
          'B',
          '(33 - 9) / 3',
          8
        )
      ];
    }
    if (callIdx === 3) {
      return [
        makeObjectiveCandidate(
          'A Port Harcourt solar array delivers energy modeled by 7w - 14 = 49 kilowatt-hours. Solve for w.',
          [
            { key: 'A', text: '7' },
            { key: 'B', text: '9' },
            { key: 'C', text: '11' },
            { key: 'D', text: '13' }
          ],
          'B',
          '(49 + 14) / 7',
          9
        )
      ];
    }
    return [
      makeObjectiveCandidate(
        'A Benin bronze foundry blends tin mass satisfying 5m + 15 = 65 kilograms. Evaluate m.',
        [
          { key: 'A', text: '8' },
          { key: 'B', text: '10' },
          { key: 'C', text: '12' },
          { key: 'D', text: '14' }
        ],
        'B',
        '(65 - 15) / 5',
        10
      )
    ];
  });

  const geminiClient = new GeminiAssessmentClient(transport, () => ({ GEMINI_API_KEY: 'test-configured-key' }));
  const service = new SchoolAssessmentGenerationService(repo, textbookProvider, geminiClient);
  const actorA = makeActor(TENANT_A, SCHOOL_A, INSTANCE_A, 'teacher-a', 'teacher', ALL_STAFF_PERMS);

  const test1 = await service.generateSchoolAssessment(actorA, {
    assessmentCategory: 'classroom_test',
    subjectReferenceId: 'General Mathematics',
    classGradeName: 'JSS 2',
    term: 'First Term',
    objectiveCount: 1
  });

  const test2 = await service.generateSchoolAssessment(actorA, {
    assessmentCategory: 'classroom_test',
    subjectReferenceId: 'General Mathematics',
    classGradeName: 'JSS 2',
    term: 'First Term',
    objectiveCount: 1
  });

  assert.equal(test2.uniquenessReport.duplicateRejections, 1);
  assert.notEqual(test1.questions[0].canonicalStemHash, test2.questions[0].canonicalStemHash);

  // Reusing an unapproved question MUST be blocked until reviewed and approved
  await assert.rejects(
    () =>
      service.generateSchoolAssessment(actorA, {
        assessmentCategory: 'continuous_assessment',
        subjectReferenceId: 'General Mathematics',
        classGradeName: 'JSS 2',
        term: 'First Term',
        objectiveCount: 1,
        authorizedReuseQuestionIds: [test1.questions[0].id],
        authorizedReuseReason: 'Remedial mastery check approved by HOD'
      }),
    (err: unknown) => err instanceof SchoolAssessmentError && err.code === 'UNAPPROVED_QUESTIONS_BLOCKED'
  );

  repo.approveQuestion(test1.questions[0].id, 'hod-a');

  // Now explicitly authorize reuse of Test 1's approved question in a revision test
  const test3 = await service.generateSchoolAssessment(actorA, {
    assessmentCategory: 'continuous_assessment',
    subjectReferenceId: 'General Mathematics',
    classGradeName: 'JSS 2',
    term: 'First Term',
    objectiveCount: 1,
    authorizedReuseQuestionIds: [test1.questions[0].id],
    authorizedReuseReason: 'Remedial mastery check approved by HOD'
  });

  assert.ok(test3.exam.selectedQuestionIds.includes(test1.questions[0].id));
  const reuseAudit = repo.state.exposures.find(
    e => e.examId === test3.exam.id && e.questionId === test1.questions[0].id
  );
  assert.equal(reuseAudit?.exposureKind, 'authorized_reuse');
  assert.equal(reuseAudit?.authorizedReuseReason, 'Remedial mastery check approved by HOD');
});

// =============================================================================
// TEST 4 — Textbook Grounding & Safe Failure on Missing Textbook
// =============================================================================
test('Test 4: Missing approved textbook stops generation before calling Gemini and reports missing curriculum content', async () => {
  const repo = new TenantIsolatedAssessmentRepository();
  const textbookProvider = new ControlledTextbookProvider();
  let geminiInvoked = false;
  const transport: GeminiAssessmentTransport = {
    async generateQuestionsJson() {
      geminiInvoked = true;
      throw new Error('Should not be called');
    }
  };
  const geminiClient = new GeminiAssessmentClient(transport, () => ({ GEMINI_API_KEY: 'test-configured-key' }));
  const service = new SchoolAssessmentGenerationService(repo, textbookProvider, geminiClient);
  const actorA = makeActor(TENANT_A, SCHOOL_A, INSTANCE_A, 'teacher-a', 'teacher', ALL_STAFF_PERMS);

  await assert.rejects(
    () =>
      service.generateSchoolQuestions(actorA, {
        subjectReferenceId: 'Astrobiology',
        classGradeName: 'SS 3',
        questionType: 'objective',
        count: 2
      }),
    (err: unknown) => {
      assert.ok(err instanceof SchoolAssessmentError);
      assert.equal(err.code, 'INSUFFICIENT_APPROVED_TEXTBOOK_CONTENT');
      assert.equal(err.statusCode, 422);
      assert.ok(Array.isArray(err.details?.missingRequirements));
      return true;
    }
  );
  assert.equal(geminiInvoked, false, 'Gemini must NOT be invoked when approved textbook content is missing');

  // Verify hallucinated chapterId / learningObjectiveId are rejected by validator
  const hallucinated = validateGeneratedQuestionCandidate(
    {
      ...makeObjectiveCandidate(
        'Find x if 2x + 6 = 14 using standard algebraic balance.',
        [
          { key: 'A', text: '2' },
          { key: 'B', text: '4' },
          { key: 'C', text: '6' },
          { key: 'D', text: '8' }
        ],
        'B'
      ),
      chapterId: 'ch-invented-999',
      learningObjectiveIds: ['lo-fake-999']
    },
    JSS2_MATH_TEXTBOOK
  );
  assert.equal(hallucinated.valid, false);
  assert.ok(hallucinated.errors.some(e => e.includes('Hallucinated or unapproved chapterId')));
  assert.ok(hallucinated.errors.some(e => e.includes('learningObjectiveIds')));
});

// =============================================================================
// TEST 5 — Objective Question & Mathematical Calculation Validation
// =============================================================================
test('Test 5: Objective validator enforces valid option keys, distinct distractors, and deterministic math accuracy', () => {
  assert.equal(evaluateSafeArithmeticExpression('(60 - 15) / 5'), 9);
  assert.equal(evaluateSafeArithmeticExpression('2^3 + 4 * 5'), 28);

  // Mismatched answer key
  const badKey = validateGeneratedQuestionCandidate(
    makeObjectiveCandidate(
      'Calculate the unknown value m in 4m - 12 = 24.',
      [
        { key: 'A', text: '6' },
        { key: 'B', text: '9' },
        { key: 'C', text: '12' },
        { key: 'D', text: '15' }
      ],
      'E'
    ),
    JSS2_MATH_TEXTBOOK
  );
  assert.equal(badKey.valid, false);
  assert.ok(badKey.errors.some(e => e.includes('does not match any provided option key')));

  // Mathematically wrong answer caught deterministically
  const wrongMath = validateGeneratedQuestionCandidate(
    makeObjectiveCandidate(
      'Calculate the unknown value m in 4m - 12 = 24.',
      [
        { key: 'A', text: '6' },
        { key: 'B', text: '9' },
        { key: 'C', text: '12' },
        { key: 'D', text: '15' }
      ],
      'A',
      '(24 + 12) / 4',
      6
    ),
    JSS2_MATH_TEXTBOOK
  );
  assert.equal(wrongMath.valid, false);
  assert.ok(wrongMath.errors.some(e => e.includes('Mathematical consistency check failed')));
});

// =============================================================================
// TEST 6 — Theory Marking Rubric Validation & Anti-Fabrication Guard
// =============================================================================
test('Test 6: Theory/practical validator enforces exact rubric mark sum and blocks fabricated past-question claims', () => {
  const badRubricSum = validateGeneratedQuestionCandidate(
    makeTheoryCandidate(
      'Derive and solve a linear equation describing the shared cost of science apparatus for two JSS 2 groups.',
      10,
      [
        { stepDescription: 'Form equation', marksAwarded: 4 },
        { stepDescription: 'Solve unknown', marksAwarded: 3 }
      ]
    ),
    JSS2_MATH_TEXTBOOK
  );
  assert.equal(badRubricSum.valid, false);
  assert.ok(badRubricSum.errors.some(e => e.includes('Marking rubric step marks sum (7) does not equal question total marks (10)')));

  const fakePastClaim = validateGeneratedQuestionCandidate(
    makeTheoryCandidate(
      'Official WAEC 2021 past question: Solve the linear equation for the perimeter of a compound.',
      10,
      [{ stepDescription: 'Complete algebraic solution', marksAwarded: 10 }]
    ),
    JSS2_MATH_TEXTBOOK
  );
  assert.equal(fakePastClaim.valid, false);
  assert.ok(fakePastClaim.errors.some(e => e.includes('verified historical past examination question')));
});

// =============================================================================
// TEST 7 — Immutable Published Snapshot & Student vs Staff Access Boundary
// =============================================================================
test('Test 7: Published examination snapshot remains immutable after question-bank edits and strips answer keys on student view', async () => {
  const repo = new TenantIsolatedAssessmentRepository();
  const textbookProvider = new ControlledTextbookProvider();
  const originalStem = 'A Jos potato cooperative packs 8b + 16 = 80 sacks per van. Solve for b.';
  const { transport } = makeScenarioTransport(() => [
    makeObjectiveCandidate(
      originalStem,
      [
        { key: 'A', text: '6' },
        { key: 'B', text: '8' },
        { key: 'C', text: '10' },
        { key: 'D', text: '12' }
      ],
      'B',
      '(80 - 16) / 8',
      8
    )
  ]);

  const geminiClient = new GeminiAssessmentClient(transport, () => ({ GEMINI_API_KEY: 'test-configured-key' }));
  const service = new SchoolAssessmentGenerationService(repo, textbookProvider, geminiClient);
  const principalA = makeActor(TENANT_A, SCHOOL_A, INSTANCE_A, 'principal-a', 'principal', ALL_STAFF_PERMS);
  const studentA = makeActor(TENANT_A, SCHOOL_A, INSTANCE_A, 'student-a', 'student', ['assessments.read']);

  const created = await service.generateSchoolAssessment(principalA, {
    assessmentCategory: 'end_of_term_exam',
    subjectReferenceId: 'General Mathematics',
    classGradeName: 'JSS 2',
    term: 'First Term',
    objectiveCount: 1
  });

  // Cannot publish before approval
  await assert.rejects(() => service.publishExamSnapshot(principalA, created.exam.id), { code: 'CONFLICT' });

  // Cannot approve exam while underlying questions remain pending_review
  await assert.rejects(
    () => service.reviewExam(principalA, created.exam.id, 'approved', 'Reviewed by Principal'),
    { code: 'UNAPPROVED_QUESTIONS_BLOCKED' }
  );

  for (const q of created.questions) {
    repo.approveQuestion(q.id, principalA.userId);
  }

  await service.reviewExam(principalA, created.exam.id, 'approved', 'Reviewed by Principal');
  const published = await service.publishExamSnapshot(principalA, created.exam.id, 'Final Term Exam Lock');

  // Re-publishing or modifying published exam fails with IMMUTABLE_SNAPSHOT_VIOLATION
  await assert.rejects(() => service.publishExamSnapshot(principalA, created.exam.id), {
    code: 'IMMUTABLE_SNAPSHOT_VIOLATION'
  });

  // Edit underlying question in school question bank -> creates v2
  const edited = await service.editQuestionBankItem(principalA, created.questions[0].id, {
    stem: 'EDITED QUESTION BANK STEM v2: Find b when 10b + 20 = 120.',
    correctAnswer: 'C',
    changeReason: 'Post-exam wording update for next session'
  });
  assert.equal(edited.version, 2);

  // Published snapshot MUST preserve exact original v1 stem and SHA-256!
  const studentView = await service.getStudentSafeSnapshot(studentA, created.exam.id);
  assert.equal(studentView.studentQuestions[0].stem, originalStem);
  assert.equal(studentView.studentQuestions[0].questionVersion, 1);
  assert.equal(studentView.snapshotSha256, published.snapshotSha256);
  assert.equal('answerKeys' in studentView, false, 'Student view must never include answerKeys');
  assert.equal('markingSchemes' in studentView, false, 'Student view must never include markingSchemes');

  // Student denied confidential marking scheme; Principal allowed
  await assert.rejects(() => service.getConfidentialMarkingScheme(studentA, created.exam.id), {
    code: 'FORBIDDEN'
  });
  const staffScheme = await service.getConfidentialMarkingScheme(principalA, created.exam.id);
  assert.equal(staffScheme.answerKeys?.[0].correctAnswer, 'B');
  assert.equal(staffScheme.markingSchemes?.length, 1);
});

// =============================================================================
// TEST 8 — Gemini Unavailable / Error Handling (NO Mock Fallback)
// =============================================================================
test('Test 8: Unconfigured Gemini fails closed with GEMINI_UNAVAILABLE and persists zero fabricated questions', async () => {
  const repo = new TenantIsolatedAssessmentRepository();
  const textbookProvider = new ControlledTextbookProvider();
  const geminiClient = new GeminiAssessmentClient(undefined, () => ({})); // Empty env -> unconfigured
  const service = new SchoolAssessmentGenerationService(repo, textbookProvider, geminiClient);
  const actorA = makeActor(TENANT_A, SCHOOL_A, INSTANCE_A, 'teacher-a', 'teacher', ALL_STAFF_PERMS);

  await assert.rejects(
    () =>
      service.generateSchoolQuestions(actorA, {
        subjectReferenceId: 'General Mathematics',
        classGradeName: 'JSS 2',
        questionType: 'objective',
        count: 2
      }),
    (err: unknown) => {
      assert.ok(err instanceof SchoolAssessmentError);
      assert.equal(err.code, 'GEMINI_UNAVAILABLE');
      assert.equal(err.statusCode, 503);
      return true;
    }
  );

  assert.equal(repo.state.questions.size, 0, 'Zero mock or fallback questions may be persisted');
  const jobs = await service.listJobs(actorA);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].status, 'failed');
  assert.equal(jobs[0].errorCode, 'GEMINI_UNAVAILABLE');
});

// =============================================================================
// TEST 9 — Persistence & Server Restart / Interrupted-Job Recovery
// =============================================================================
test('Test 9: Persisted assessments survive service restart and stale running jobs are safely recovered', async () => {
  const durableState = createEmptyDurableState();
  const repo1 = new TenantIsolatedAssessmentRepository(durableState);
  const textbookProvider = new ControlledTextbookProvider();
  const { transport } = makeScenarioTransport(() => [
    makeObjectiveCandidate(
      'An Ibadan printing press calculates bindery time via 9t - 18 = 72 minutes. Compute t.',
      [
        { key: 'A', text: '8' },
        { key: 'B', text: '10' },
        { key: 'C', text: '12' },
        { key: 'D', text: '14' }
      ],
      'B',
      '(72 + 18) / 9',
      10
    )
  ]);

  const geminiClient = new GeminiAssessmentClient(transport, () => ({ GEMINI_API_KEY: 'test-configured-key' }));
  const serviceBeforeRestart = new SchoolAssessmentGenerationService(repo1, textbookProvider, geminiClient);
  const actorA = makeActor(TENANT_A, SCHOOL_A, INSTANCE_A, 'teacher-a', 'teacher', ALL_STAFF_PERMS);

  const created = await serviceBeforeRestart.generateSchoolAssessment(actorA, {
    assessmentCategory: 'continuous_assessment',
    subjectReferenceId: 'General Mathematics',
    classGradeName: 'JSS 2',
    term: 'Second Term',
    objectiveCount: 1
  });

  // Simulate an interrupted job left in 'running' state 15 minutes before restart
  const staleJob = await repo1.createGenerationJob(actorA.tenant, {
    schoolId: SCHOOL_A,
    applicationInstanceId: INSTANCE_A,
    correlationId: 'corr-interrupted',
    jobKind: 'classroom_test',
    subjectReferenceId: 'nerdc-mathematics',
    classGradeName: 'JSS 2',
    curriculumVersionId: 'NERDC-9YEAR-BASIC-2024',
    topicReferenceIds: ['topic-jss2-linear-eq'],
    requestPayload: {},
    maxAttempts: 3,
    requestedBy: actorA.userId,
    requestedByRole: actorA.role
  });
  const storedStale = durableState.jobs.get(staleJob.id)!;
  storedStale.status = 'running';
  storedStale.updatedAt = new Date(Date.now() - 15 * 60_000).toISOString();

  // Instantiate fresh repository & service instances simulating process restart
  const repoAfterRestart = new TenantIsolatedAssessmentRepository(durableState);
  const serviceAfterRestart = new SchoolAssessmentGenerationService(
    repoAfterRestart,
    textbookProvider,
    geminiClient
  );

  const reloadedExam = await serviceAfterRestart.getExam(actorA, created.exam.id);
  assert.equal(reloadedExam.id, created.exam.id);
  assert.equal(reloadedExam.examCode, created.exam.examCode);

  const recovered = await serviceAfterRestart.recoverInterruptedJobs(actorA, 5);
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].id, staleJob.id);
  assert.equal(recovered[0].status, 'failed');
  assert.equal(recovered[0].errorCode, 'JOB_INTERRUPTED_ON_RESTART');
});

// =============================================================================
// TEST 10 — Concurrent Multi-School Generation & Idempotency
// =============================================================================
test('Test 10: Concurrent generation across School A and School B isolates records, usage attribution, and idempotency keys', async () => {
  const repo = new TenantIsolatedAssessmentRepository();
  const textbookProvider = new ControlledTextbookProvider();
  let transportCalls = 0;
  const { transport } = makeScenarioTransport(callIdx => {
    transportCalls += 1;
    const scenarios = [
      'A Calabar cocoa warehouse weighs crates via 4c + 12 = 52 kilograms. Find c.',
      'A Maiduguri solar clinic estimates battery charge via 6r - 18 = 42 hours. Find r.'
    ];
    const stem = scenarios[(callIdx - 1) % scenarios.length];
    return [
      makeObjectiveCandidate(
        stem,
        [
          { key: 'A', text: '8' },
          { key: 'B', text: '10' },
          { key: 'C', text: '12' },
          { key: 'D', text: '14' }
        ],
        'B',
        callIdx === 1 ? '(52 - 12) / 4' : '(42 + 18) / 6',
        10
      )
    ];
  });

  const geminiClient = new GeminiAssessmentClient(transport, () => ({ GEMINI_API_KEY: 'test-configured-key' }));
  const service = new SchoolAssessmentGenerationService(repo, textbookProvider, geminiClient);
  const actorA = makeActor(TENANT_A, SCHOOL_A, INSTANCE_A, 'teacher-a', 'teacher', ALL_STAFF_PERMS);
  const actorB = makeActor(TENANT_B, SCHOOL_B, INSTANCE_B, 'teacher-b', 'teacher', ALL_STAFF_PERMS);

  const [resA, resB] = await Promise.all([
    service.generateSchoolQuestions(actorA, {
      subjectReferenceId: 'General Mathematics',
      classGradeName: 'JSS 2',
      questionType: 'objective',
      count: 1,
      idempotencyKey: 'idem-school-a-001'
    }),
    service.generateSchoolQuestions(actorB, {
      subjectReferenceId: 'General Mathematics',
      classGradeName: 'JSS 2',
      questionType: 'objective',
      count: 1,
      idempotencyKey: 'idem-school-b-001'
    })
  ]);

  assert.equal(resA.questions[0].tenantId, TENANT_A);
  assert.equal(resB.questions[0].tenantId, TENANT_B);
  assert.notEqual(resA.questions[0].canonicalStemHash, resB.questions[0].canonicalStemHash);

  // Replay School A idempotency key -> returns existing persisted job without invoking Gemini again
  const callsBeforeReplay = transportCalls;
  const replayedA = await service.generateSchoolQuestions(actorA, {
    subjectReferenceId: 'General Mathematics',
    classGradeName: 'JSS 2',
    questionType: 'objective',
    count: 1,
    idempotencyKey: 'idem-school-a-001'
  });
  assert.equal(replayedA.job.id, resA.job.id);
  assert.equal(transportCalls, callsBeforeReplay);

  const usageA = await service.getUsageSummary(actorA);
  const usageB = await service.getUsageSummary(actorB);
  assert.equal(usageA.tenantId, TENANT_A);
  assert.equal(usageB.tenantId, TENANT_B);
  assert.equal(usageA.totalTokens, 700);
  assert.equal(usageB.totalTokens, 700);
});

// =============================================================================
// TEST 11 — Global Cross-School Duplicate & Skeleton Clone Rejection + Regeneration
// =============================================================================
test('Test 11: Cross-school exact and structural-skeleton duplicates are rejected without leaking School A text and regenerated cleanly', async () => {
  const repo = new TenantIsolatedAssessmentRepository();
  const textbookProvider = new ControlledTextbookProvider();
  const schoolASecretStem = 'Ada bought 4 notebooks and a ₦200 ruler for a total of ₦1000. Find the cost of one notebook.';

  const { transport, promptsSeen } = makeScenarioTransport(callIdx => {
    if (callIdx === 1) {
      // School A original question
      return [
        makeObjectiveCandidate(
          schoolASecretStem,
          [
            { key: 'A', text: '150' },
            { key: 'B', text: '200' },
            { key: 'C', text: '250' },
            { key: 'D', text: '300' }
          ],
          'B',
          '(1000 - 200) / 4',
          200
        )
      ];
    }
    if (callIdx === 2) {
      // School B Attempt 1: Gemini returns a structural-skeleton clone (swapped name + numbers only!)
      return [
        makeObjectiveCandidate(
          'Musa bought 6 notebooks and a ₦300 ruler for a total of ₦1500. Find the cost of one notebook.',
          [
            { key: 'A', text: '150' },
            { key: 'B', text: '200' },
            { key: 'C', text: '250' },
            { key: 'D', text: '300' }
          ],
          'B',
          '(1500 - 300) / 6',
          200
        )
      ];
    }
    // School B Attempt 2: Gemini produces a genuinely fresh geometric scenario
    return [
      makeObjectiveCandidate(
        'An isosceles triangle banner has two equal slanting edges of length y cm and a base of 14 cm with perimeter 50 cm. Determine y.',
        [
          { key: 'A', text: '16' },
          { key: 'B', text: '18' },
          { key: 'C', text: '20' },
          { key: 'D', text: '22' }
        ],
        'B',
        '(50 - 14) / 2',
        18
      )
    ];
  });

  const geminiClient = new GeminiAssessmentClient(transport, () => ({ GEMINI_API_KEY: 'test-configured-key' }));
  const service = new SchoolAssessmentGenerationService(repo, textbookProvider, geminiClient);
  const actorA = makeActor(TENANT_A, SCHOOL_A, INSTANCE_A, 'teacher-a', 'teacher', ALL_STAFF_PERMS);
  const actorB = makeActor(TENANT_B, SCHOOL_B, INSTANCE_B, 'teacher-b', 'teacher', ALL_STAFF_PERMS);

  await service.generateSchoolQuestions(actorA, {
    subjectReferenceId: 'General Mathematics',
    classGradeName: 'JSS 2',
    questionType: 'objective',
    count: 1
  });

  const resB = await service.generateSchoolQuestions(actorB, {
    subjectReferenceId: 'General Mathematics',
    classGradeName: 'JSS 2',
    questionType: 'objective',
    count: 1
  });

  assert.equal(resB.uniquenessReport.duplicateRejections, 1);
  assert.equal(resB.uniquenessReport.attemptsUsed, 2);
  assert.ok(resB.questions[0].stem.includes('isosceles triangle banner'));

  // Privacy invariant: School B's retry prompt MUST NEVER contain School A's stem, tenant ID, or school ID!
  const retryPrompt = promptsSeen[2];
  assert.equal(retryPrompt.includes('Ada bought'), false);
  assert.equal(retryPrompt.includes(TENANT_A), false);
  assert.equal(retryPrompt.includes(SCHOOL_A), false);

  // Bounded retry exhaustion fails closed with UNIQUENESS_EXHAUSTED
  const { transport: stubbornTransport } = makeScenarioTransport(() => [
    makeObjectiveCandidate(
      schoolASecretStem,
      [
        { key: 'A', text: '150' },
        { key: 'B', text: '200' },
        { key: 'C', text: '250' },
        { key: 'D', text: '300' }
      ],
      'B',
      '(1000 - 200) / 4',
      200
    )
  ]);
  const stubbornService = new SchoolAssessmentGenerationService(
    repo,
    textbookProvider,
    new GeminiAssessmentClient(stubbornTransport, () => ({ GEMINI_API_KEY: 'test-configured-key' })),
    2
  );
  await assert.rejects(
    () =>
      stubbornService.generateSchoolQuestions(actorB, {
        subjectReferenceId: 'General Mathematics',
        classGradeName: 'JSS 2',
        questionType: 'objective',
        count: 1
      }),
    { code: 'UNIQUENESS_EXHAUSTED' }
  );
});

// =============================================================================
// TEST 12 — Fail-Closed PostgreSQL Unavailability + Migration 054 Static Verification
// =============================================================================
test('Test 12: Engine fails closed when PostgreSQL is unavailable (no JSON/in-memory fallback) and migration 054 enforces RLS and snapshot immutability', async () => {
  const unbackedRepo = new PostgresSchoolAssessmentRepository(null);
  const actorA = makeActor(TENANT_A, SCHOOL_A, INSTANCE_A, 'teacher-a', 'teacher', ALL_STAFF_PERMS);

  await assert.rejects(
    () => unbackedRepo.listGenerationJobs(actorA.tenant, INSTANCE_A),
    (err: unknown) => {
      assert.ok(err instanceof SchoolAssessmentError);
      assert.equal(err.code, 'ASSESSMENT_PERSISTENCE_UNAVAILABLE');
      assert.equal(err.statusCode, 503);
      return true;
    }
  );

  // Verify migration 054 SQL defines Forced RLS, snapshot immutability trigger, and privacy-preserving functions
  const migrationPath = path.resolve(
    process.cwd(),
    'src/db/migrations/054_school_gemini_assessment_generation_engine.sql'
  );
  const sql = fs.readFileSync(migrationPath, 'utf8');
  assert.ok(sql.includes('CREATE TABLE IF NOT EXISTS production.instance_assessment_generation_jobs'));
  assert.ok(sql.includes('CREATE TABLE IF NOT EXISTS production.instance_exam_snapshots'));
  assert.ok(sql.includes('CREATE TABLE IF NOT EXISTS production.platform_question_uniqueness_registry'));
  assert.ok(sql.includes('FORCE ROW LEVEL SECURITY'));
  assert.ok(sql.includes('prevent_published_exam_snapshot_mutation'));
  assert.ok(sql.includes('fetch_anonymized_question_fingerprints'));
  assert.ok(sql.includes('fetch_anonymized_assessment_fingerprints'));
  assert.ok(sql.includes("'assessments.generate'"));
  assert.ok(sql.includes("'assessments.publish'"));
  assert.ok(sql.includes("'assessments.marking_scheme.read'"));

  // Sanity-verify uniqueness engine catches near-duplicate paraphrase directly
  const fp1 = buildQuestionFingerprint({
    stem: 'Calculate the value of x when three times x plus seven equals twenty-eight.'
  });
  const fp2 = buildQuestionFingerprint({
    stem: 'Calculate the value of x when three times x plus seven equals twenty-eight!'
  });
  const evalDup = evaluateQuestionUniqueness({
    candidate: fp2,
    existingFingerprints: [
      {
        isSameTenant: false,
        assessmentTier: 'high_stakes_exam',
        canonicalHash: fp1.canonicalHash,
        skeletonHash: fp1.skeletonHash,
        shingleHashes: fp1.shingleHashes,
        semanticVector: fp1.semanticVector,
        embeddingModel: fp1.embeddingModel
      }
    ],
    batchFingerprints: [],
    tier: 'high_stakes_exam'
  });
  assert.equal(evalDup.unique, false);
  assert.equal(evalDup.scope, 'cross_school');
});
