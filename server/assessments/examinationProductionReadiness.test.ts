import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { QueryResult, QueryResultRow } from 'pg';
import type {
  AssessmentGenerationJobDto,
  ConfidentialAnswerKeyDto,
  ConfidentialMarkingSchemeEntryDto,
  GeneratedAssessmentQuestionDto,
  PublishedExamSnapshotDto,
  SchoolAiQuotaDto,
  SchoolAiUsageSummaryDto,
  SchoolAssessmentCategory,
  SchoolExamConfigurationDto,
  StudentSafeSnapshotQuestionDto
} from '../../packages/shared-types/src/assessmentGeneration';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import type { VerifiedTenantPrincipal as TenantPrincipal } from '../db/tenantContext';
import { TEST_CONTROL_PLANE_SECRET } from '../db/testSupport';
import { FeatureLifecycleService } from '../features/featureLifecycleService';
import {
  buildTestPlatformPrincipal,
  buildTestTenantPrincipal,
  createMockReusableFeaturesPool
} from '../features/reusableFeaturesTestHelpers';
import { CbtLockdownError, SecureCbtLockdownService } from '../cbt/cbtLockdownService';
import { parseAndValidateBulkImport } from '../questionBank/bulkImportParser';
import { listCuratedSampleDatasets, loadCuratedSampleExamDataset } from '../questionBank/sampleExamDataset';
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
import type { TextbookGroundingProvider } from './centralTextbookRetrievalAdapter';
import {
  ALL_CANONICAL_QUESTION_TYPES,
  checkNoExaminationTenantTampering,
  computeDeterministicGrade,
  validateExamComposition
} from './examinationEcosystemContract';
import { GeminiAssessmentClient, type GeminiAssessmentTransport } from './geminiAssessmentClient';
import { validateGeneratedQuestionCandidate } from './questionValidator';
import { computeCentroidVector, sha256Hex } from './uniquenessEngine';

process.env.CONTROL_PLANE_SECRET ||= TEST_CONTROL_PLANE_SECRET;

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const SCHOOL_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const INSTANCE_A = 'aaaa1111-1111-4111-8111-111111111111';

const TENANT_B = '22222222-2222-4222-8222-222222222222';
const SCHOOL_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const INSTANCE_B = 'bbbb2222-2222-4222-8222-222222222222';

const TEACHER_A1 = '55555555-5555-4555-8555-555555555501';
const PRINCIPAL_A = '55555555-5555-4555-8555-555555555502';
const MODERATOR_A = '55555555-5555-4555-8555-555555555503';
const STUDENT_A1 = '77777777-7777-4777-8777-777777777701';
const STUDENT_A2 = '77777777-7777-4777-8777-777777777702';

const TEACHER_B1 = '66666666-6666-4666-8666-666666666601';
const PRINCIPAL_B = '66666666-6666-4666-8666-666666666602';
const STUDENT_B1 = '88888888-8888-4888-8888-888888888801';

const ALL_STAFF_PERMS = [
  'assessments.generate',
  'assessments.read',
  'assessments.review',
  'assessments.publish',
  'assessments.marking_scheme.read',
  'assessments.usage.read',
  'assessments.results.approve',
  'assessments.results.publish',
  'assessments.appeals.manage',
  'question_bank.manage',
  'question_bank.read'
];

function makeActor(
  tenantId: string,
  schoolId: string,
  instanceId: string,
  userId: string,
  role: string,
  permissions: string[]
): VerifiedAssessmentActor {
  return {
    tenant: buildTestTenantPrincipal(tenantId, userId, role),
    schoolId,
    applicationInstanceId: instanceId,
    userId,
    role,
    permissions: new Set(permissions)
  };
}

const SS2_PHYSICS_TEXTBOOK: TextbookGroundingPackage = {
  curriculumVersionId: 'NERDC-SS-2024',
  educationLevel: 'senior_secondary',
  subjectId: 'nerdc-physics',
  subjectName: 'Physics',
  classGradeName: 'SS 2',
  textbookId: 'tb-ss2-physics-2024',
  textbookTitle: 'NERDC Approved Senior Secondary Physics for SS 2',
  textbookVersion: '3.0.0',
  publicationStatus: 'published',
  editorialApprovalStatus: 'approved',
  chapters: [
    {
      chapterId: 'ch-ss2-motion',
      chapterNumber: 1,
      title: 'Newton Laws of Motion and Momentum',
      summary: 'Covers inertia, F=ma, momentum conservation, and impulse in everyday mechanics.',
      topicIds: ['topic-ss2-motion'],
      learningObjectiveIds: ['lo-ss2-newton-laws', 'lo-ss2-momentum'],
      sections: [
        {
          sectionId: 'sec-ss2-newton-2',
          sectionNumber: 1,
          title: 'Newton Second Law',
          contentMarkdown: 'Force equals rate of change of momentum: F = ma. SI unit of force is the Newton (N).',
          examples: [{ problem: 'Find force for m=4kg, a=5m/s^2', solution: 'F = 4 * 5 = 20 N' }],
          workedSolutions: [],
          practicalActivities: ['Measure trolley acceleration using ticker timer.'],
          keyVocabulary: ['Newton', 'momentum', 'inertia', 'acceleration'],
          commonMisconceptions: ['Confusing mass with weight']
        }
      ]
    }
  ],
  topics: [{ id: 'topic-ss2-motion', title: 'Laws of Motion', term: 'First Term' }],
  learningObjectives: [
    {
      id: 'lo-ss2-newton-laws',
      topicId: 'topic-ss2-motion',
      description: 'Apply Newton laws of motion to calculate force and acceleration.',
      bloomLevel: 'Applying'
    },
    {
      id: 'lo-ss2-momentum',
      topicId: 'topic-ss2-motion',
      description: 'Explain linear momentum and conservation of momentum in collisions.',
      bloomLevel: 'Understanding'
    }
  ],
  assessmentStandards: ['WAEC/NECO SSCE Physics Standard'],
  retrievedAt: new Date().toISOString()
};

class InMemoryHardenedAssessmentRepo implements SchoolAssessmentRepositoryContract {
  public readonly jobs = new Map<string, AssessmentGenerationJobDto>();
  public readonly questions = new Map<string, GeneratedAssessmentQuestionDto>();
  public readonly exams = new Map<string, SchoolExamConfigurationDto>();
  public readonly snapshots = new Map<string, PublishedExamSnapshotDto>();
  public readonly questionFingerprints: Array<
    StoredAnonymizedQuestionFingerprint & {
      ownerTenantId: string;
      subjectReferenceId: string;
      classGradeName: string;
    }
  > = [];
  public readonly assessmentFingerprints: Array<
    StoredAnonymizedAssessmentFingerprint & {
      ownerTenantId: string;
      subjectReferenceId: string;
      classGradeName: string;
    }
  > = [];
  public readonly usageRecords: Array<{
    tenantId: string;
    schoolId: string;
    applicationInstanceId: string;
    jobId: string;
    geminiModel: string;
    promptTokens: number;
    candidatesTokens: number;
    totalTokens: number;
    estimatedCostUsd: number;
    createdAt: Date;
  }> = [];
  public readonly quotas = new Map<string, SchoolAiQuotaDto>();
  public readonly markingSchemeAudits: Array<Record<string, unknown>> = [];
  public readonly printAudits: Array<Record<string, unknown>> = [];

  async resolveSchoolIdForInstance(
    principal: TenantPrincipal,
    applicationInstanceId: string
  ): Promise<string> {
    if (applicationInstanceId === INSTANCE_A) return SCHOOL_A;
    if (applicationInstanceId === INSTANCE_B) return SCHOOL_B;
    return principal.tenantId === TENANT_A ? SCHOOL_A : SCHOOL_B;
  }

  async findJobByIdempotencyKey(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    idempotencyKey: string
  ): Promise<AssessmentGenerationJobDto | null> {
    for (const j of this.jobs.values()) {
      if (
        j.tenantId === principal.tenantId &&
        j.applicationInstanceId === applicationInstanceId &&
        j.idempotencyKey === idempotencyKey
      ) {
        return structuredClone(j);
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
      resultSummary: {},
      checkpointState: {},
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
      requestedBy: input.requestedBy,
      requestedByRole: input.requestedByRole,
      startedAt: null,
      completedAt: null,
      lastCheckpointAt: null,
      preservedQuestionIds: [],
      resumedCount: 0,
      createdAt: now,
      updatedAt: now
    };
    this.jobs.set(job.id, job);
    return structuredClone(job);
  }

  async updateGenerationJob(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    jobId: string,
    patch: Parameters<SchoolAssessmentRepositoryContract['updateGenerationJob']>[3]
  ): Promise<AssessmentGenerationJobDto> {
    const existing = this.jobs.get(jobId);
    if (!existing || existing.tenantId !== principal.tenantId || existing.applicationInstanceId !== applicationInstanceId) {
      throw new SchoolAssessmentError('NOT_FOUND', 'Generation job not found.', 404);
    }
    const updated: AssessmentGenerationJobDto = {
      ...existing,
      ...patch,
      updatedAt: new Date().toISOString()
    };
    this.jobs.set(jobId, updated);
    return structuredClone(updated);
  }

  async recordGenerationHistory(): Promise<void> {}

  async getGenerationJob(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    jobId: string
  ): Promise<AssessmentGenerationJobDto | null> {
    const j = this.jobs.get(jobId);
    if (!j || j.tenantId !== principal.tenantId || j.applicationInstanceId !== applicationInstanceId) return null;
    return structuredClone(j);
  }

  async listGenerationJobs(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    limit = 25
  ): Promise<AssessmentGenerationJobDto[]> {
    return Array.from(this.jobs.values())
      .filter(j => j.tenantId === principal.tenantId && j.applicationInstanceId === applicationInstanceId)
      .slice(0, limit)
      .map(j => structuredClone(j));
  }

  async cancelGenerationJob(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    jobId: string
  ): Promise<AssessmentGenerationJobDto> {
    return this.updateGenerationJob(principal, applicationInstanceId, jobId, {
      status: 'cancelled',
      completedAt: new Date().toISOString()
    });
  }

  async recoverInterruptedJobs(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    staleBeforeIso: string
  ): Promise<AssessmentGenerationJobDto[]> {
    const recovered: AssessmentGenerationJobDto[] = [];
    const cutoff = Date.parse(staleBeforeIso);
    for (const [id, job] of this.jobs.entries()) {
      if (
        job.tenantId === principal.tenantId &&
        job.applicationInstanceId === applicationInstanceId &&
        ['queued', 'running', 'validating', 'deduplicating'].includes(job.status) &&
        Date.parse(job.updatedAt) <= cutoff
      ) {
        const preserved = job.preservedQuestionIds || [];
        const next: AssessmentGenerationJobDto =
          preserved.length > 0
            ? {
                ...job,
                status: 'recoverable',
                errorCode: 'JOB_INTERRUPTED_RECOVERABLE',
                errorMessage: `Interrupted after persisting ${preserved.length} validated question(s). Safe to resume.`,
                updatedAt: new Date().toISOString()
              }
            : {
                ...job,
                status: 'failed',
                errorCode: 'JOB_INTERRUPTED_ON_RESTART',
                errorMessage: 'Generation job interrupted before persisting items.',
                completedAt: new Date().toISOString(),
                updatedAt: new Date().toISOString()
              };
        this.jobs.set(id, next);
        recovered.push(structuredClone(next));
      }
    }
    return recovered;
  }

  async fetchAnonymizedQuestionFingerprints(
    principal: TenantPrincipal,
    subjectReferenceId: string,
    classGradeName: string
  ): Promise<StoredAnonymizedQuestionFingerprint[]> {
    return this.questionFingerprints
      .filter(fp => fp.subjectReferenceId === subjectReferenceId && fp.classGradeName === classGradeName)
      .map(fp => ({
        isSameTenant: fp.ownerTenantId === principal.tenantId,
        assessmentTier: fp.assessmentTier,
        canonicalHash: fp.canonicalHash,
        skeletonHash: fp.skeletonHash,
        shingleHashes: [...fp.shingleHashes],
        semanticVector: [...fp.semanticVector],
        embeddingModel: fp.embeddingModel
      }));
  }

  async fetchAnonymizedAssessmentFingerprints(
    principal: TenantPrincipal,
    subjectReferenceId: string,
    classGradeName: string
  ): Promise<StoredAnonymizedAssessmentFingerprint[]> {
    return this.assessmentFingerprints
      .filter(fp => fp.subjectReferenceId === subjectReferenceId && fp.classGradeName === classGradeName)
      .map(fp => ({
        isSameTenant: fp.ownerTenantId === principal.tenantId,
        assessmentCategory: fp.assessmentCategory,
        questionHashes: [...fp.questionHashes],
        skeletonHashes: [...fp.skeletonHashes],
        topicDistribution: { ...fp.topicDistribution },
        centroidVector: [...fp.centroidVector],
        compositionSha256: fp.compositionSha256
      }));
  }

  async persistGeneratedQuestions(
    principal: TenantPrincipal,
    input: Parameters<SchoolAssessmentRepositoryContract['persistGeneratedQuestions']>[1]
  ): Promise<GeneratedAssessmentQuestionDto[]> {
    const persisted: GeneratedAssessmentQuestionDto[] = [];
    const now = new Date().toISOString();

    for (const c of input.candidates) {
      const id = crypto.randomUUID();
      const q: GeneratedAssessmentQuestionDto = {
        id,
        tenantId: principal.tenantId,
        schoolId: input.schoolId,
        applicationInstanceId: input.applicationInstanceId,
        generationJobId: input.jobId,
        subjectReferenceId: input.subjectReferenceId,
        classGradeName: input.classGradeName,
        topicReferenceId: c.topicId,
        learningObjectiveIds: [...c.learningObjectiveIds],
        curriculumVersionId: input.curriculumVersionId,
        questionType: c.questionType,
        stem: c.stem,
        options: c.normalizedOptions ?? c.options ?? null,
        correctAnswer: c.normalizedCorrectAnswer ?? c.correctAnswer,
        explanation: c.explanation,
        markingRubric: c.normalizedRubric ?? c.markingRubric ?? null,
        marks: c.marks,
        difficulty: c.difficulty,
        cognitiveDemand: c.cognitiveDemand,
        reviewStatus: 'pending_review',
        requiresHumanAcademicReview: true,
        sourceType: 'ai_practice',
        sourceReference: c.groundingRef
          ? `${c.groundingRef.textbookId}@${c.groundingRef.textbookVersion}`
          : 'central_textbook',
        provenanceOrigin: 'gemini_textbook_grounded',
        textbookId: c.groundingRef?.textbookId ?? null,
        textbookTitle: c.groundingRef?.textbookTitle ?? null,
        textbookVersion: c.groundingRef?.textbookVersion ?? null,
        chapterId: c.groundingRef?.chapterId ?? c.chapterId ?? null,
        chapterTitle: c.groundingRef?.chapterTitle ?? null,
        sectionId: c.groundingRef?.sectionId ?? c.sectionId ?? null,
        sectionTitle: c.groundingRef?.sectionTitle ?? null,
        canonicalStemHash: c.fingerprint.canonicalHash,
        skeletonHash: c.fingerprint.skeletonHash,
        geminiModel: input.geminiModel,
        version: 1,
        reviewerId: null,
        approvalTimestamp: null,
        exposureCount: 0,
        createdBy: input.createdBy,
        createdAt: now,
        updatedAt: now
      };
      this.questions.set(id, q);
      persisted.push(structuredClone(q));

      this.questionFingerprints.push({
        ownerTenantId: principal.tenantId,
        subjectReferenceId: input.subjectReferenceId,
        classGradeName: input.classGradeName,
        isSameTenant: true,
        assessmentTier: input.assessmentTier,
        canonicalHash: c.fingerprint.canonicalHash,
        skeletonHash: c.fingerprint.skeletonHash,
        shingleHashes: [...c.fingerprint.shingleHashes],
        semanticVector: [...c.fingerprint.semanticVector],
        embeddingModel: c.fingerprint.embeddingModel
      });
    }
    return persisted;
  }

  async getQuestionsByIds(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    questionIds: string[]
  ): Promise<GeneratedAssessmentQuestionDto[]> {
    const out: GeneratedAssessmentQuestionDto[] = [];
    for (const id of questionIds) {
      const q = this.questions.get(id);
      if (q && q.tenantId === principal.tenantId && q.applicationInstanceId === applicationInstanceId) {
        out.push(structuredClone(q));
      }
    }
    return out;
  }

  async updateQuestionContent(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    questionId: string,
    patch: Parameters<SchoolAssessmentRepositoryContract['updateQuestionContent']>[3]
  ): Promise<GeneratedAssessmentQuestionDto> {
    const q = this.questions.get(questionId);
    if (!q || q.tenantId !== principal.tenantId || q.applicationInstanceId !== applicationInstanceId) {
      throw new SchoolAssessmentError('NOT_FOUND', 'Question not found.', 404);
    }
    const updated: GeneratedAssessmentQuestionDto = {
      ...q,
      ...(patch.stem !== undefined ? { stem: patch.stem } : {}),
      ...(patch.correctAnswer !== undefined ? { correctAnswer: patch.correctAnswer } : {}),
      ...(patch.explanation !== undefined ? { explanation: patch.explanation } : {}),
      ...(patch.marks !== undefined ? { marks: patch.marks } : {}),
      version: (q.version || 1) + 1,
      updatedAt: new Date().toISOString()
    };
    this.questions.set(questionId, updated);
    return structuredClone(updated);
  }

  approveQuestionForTest(questionId: string): void {
    const q = this.questions.get(questionId);
    if (q) {
      q.reviewStatus = 'approved';
    }
  }

  async createSchoolExamConfiguration(
    principal: TenantPrincipal,
    input: Parameters<SchoolAssessmentRepositoryContract['createSchoolExamConfiguration']>[1]
  ): Promise<SchoolExamConfigurationDto> {
    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    const exam: SchoolExamConfigurationDto = {
      id,
      tenantId: principal.tenantId,
      schoolId: input.schoolId,
      applicationInstanceId: input.applicationInstanceId,
      blueprintId: null,
      examCode: `EXM-${id.slice(0, 6).toUpperCase()}`,
      generationJobId: input.jobId,
      title: input.title,
      assessmentCategory: input.assessmentCategory,
      examBodyStandard: input.examBodyStandard ?? null,
      subjectReferenceId: input.subjectReferenceId,
      classGradeName: input.classGradeName,
      term: input.term,
      academicSession: input.academicSession,
      curriculumVersionId: input.curriculumVersionId,
      durationMinutes: input.durationMinutes,
      totalMarks: input.totalMarks,
      passMark: Math.round(input.totalMarks * 0.5),
      deliveryMode: 'hybrid',
      requiresSeparationOfDuties: true,
      instructions: [...input.instructions],
      selectedQuestionIds: input.selectedQuestions.map(q => q.id),
      generationHash: sha256Hex(id),
      isLocked: false,
      authorizedByPrincipal: false,
      authorizedBy: null,
      authorizedAt: null,
      markingSchemeUnlocked: false,
      publicationStatus: 'draft',
      activeSnapshotId: null,
      revisionNumber: input.revisionNumber ?? 1,
      parentExamId: input.parentExamId ?? null,
      textbookReferences: structuredClone(input.textbookReferences),
      createdBy: input.createdBy,
      createdAt: now,
      updatedAt: now
    };
    this.exams.set(id, exam);

    const topicDist: Record<string, number> = {};
    for (const q of input.selectedQuestions) {
      topicDist[q.topicReferenceId] = (topicDist[q.topicReferenceId] || 0) + 1;
    }
    this.assessmentFingerprints.push({
      ownerTenantId: principal.tenantId,
      subjectReferenceId: input.subjectReferenceId,
      classGradeName: input.classGradeName,
      isSameTenant: true,
      assessmentCategory: input.assessmentCategory,
      compositionSha256: sha256Hex(input.questionFingerprints.map(f => f.canonicalHash).sort().join('|')),
      questionHashes: input.questionFingerprints.map(f => f.canonicalHash),
      skeletonHashes: input.questionFingerprints.map(f => f.skeletonHash),
      topicDistribution: topicDist,
      centroidVector: computeCentroidVector(
        input.questionFingerprints.map(f => f.semanticVector).filter((v): v is number[] => Array.isArray(v))
      )
    });
    return structuredClone(exam);
  }

  async getSchoolExamConfiguration(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    examId: string
  ): Promise<SchoolExamConfigurationDto | null> {
    const e = this.exams.get(examId);
    if (!e || e.tenantId !== principal.tenantId || e.applicationInstanceId !== applicationInstanceId) return null;
    return structuredClone(e);
  }

  async listSchoolExamConfigurations(
    principal: TenantPrincipal,
    applicationInstanceId: string
  ): Promise<SchoolExamConfigurationDto[]> {
    return Array.from(this.exams.values())
      .filter(e => e.tenantId === principal.tenantId && e.applicationInstanceId === applicationInstanceId)
      .map(e => structuredClone(e));
  }

  async reviewSchoolExam(
    principal: TenantPrincipal,
    input: Parameters<SchoolAssessmentRepositoryContract['reviewSchoolExam']>[1]
  ): Promise<SchoolExamConfigurationDto> {
    const e = this.exams.get(input.examId);
    if (!e || e.tenantId !== principal.tenantId || e.applicationInstanceId !== input.applicationInstanceId) {
      throw new SchoolAssessmentError('NOT_FOUND', 'Exam configuration not found.', 404);
    }
    const nextStatus: SchoolExamConfigurationDto['publicationStatus'] =
      input.decision === 'submitted'
        ? 'pending_review'
        : input.decision === 'approved'
        ? 'approved'
        : input.decision === 'changes_requested'
        ? 'draft'
        : 'archived';
    const updated: SchoolExamConfigurationDto = {
      ...e,
      publicationStatus: nextStatus,
      ...(nextStatus === 'approved'
        ? {
            authorizedByPrincipal: true,
            authorizedBy: input.reviewerId,
            authorizedAt: new Date().toISOString()
          }
        : {}),
      updatedAt: new Date().toISOString()
    };
    this.exams.set(input.examId, updated);
    return structuredClone(updated);
  }

  async publishImmutableExamSnapshot(
    principal: TenantPrincipal,
    input: Parameters<SchoolAssessmentRepositoryContract['publishImmutableExamSnapshot']>[1]
  ): Promise<PublishedExamSnapshotDto> {
    const e = this.exams.get(input.examId);
    if (!e || e.tenantId !== principal.tenantId || e.applicationInstanceId !== input.applicationInstanceId) {
      throw new SchoolAssessmentError('NOT_FOUND', 'Exam not found.', 404);
    }
    const qs = await this.getQuestionsByIds(principal, input.applicationInstanceId, e.selectedQuestionIds);
    const studentSafe: StudentSafeSnapshotQuestionDto[] = qs.map((q, idx) => ({
      questionNumber: idx + 1,
      questionId: q.id,
      questionVersion: q.version || 1,
      section: q.questionType === 'objective' ? 'Section A: Objective' : 'Section B: Theory',
      questionType: q.questionType,
      stem: q.stem,
      options: q.options,
      marks: q.marks,
      difficulty: q.difficulty,
      topicReferenceId: q.topicReferenceId
    }));
    const answerKeys: ConfidentialAnswerKeyDto[] = qs.map((q, idx) => ({
      questionNumber: idx + 1,
      questionId: q.id,
      questionVersion: q.version || 1,
      correctAnswer: q.correctAnswer,
      explanation: q.explanation,
      marks: q.marks
    }));
    const markingSchemes: ConfidentialMarkingSchemeEntryDto[] = qs.map((q, idx) => ({
      questionNumber: idx + 1,
      questionId: q.id,
      section: q.questionType === 'objective' ? 'Section A: Objective' : 'Section B: Theory',
      totalMarks: q.marks,
      modelAnswer: q.correctAnswer,
      stepBreakdown:
        q.markingRubric && q.markingRubric.length > 0
          ? q.markingRubric
          : [{ stepDescription: 'Correct answer', marksAwarded: q.marks }],
      partialCreditRules: q.explanation
    }));

    const snapId = crypto.randomUUID();
    const sha = sha256Hex(JSON.stringify({ examId: e.id, studentSafe, answerKeys }));
    const snap: PublishedExamSnapshotDto = {
      id: snapId,
      examConfigurationId: e.id,
      tenantId: principal.tenantId,
      schoolId: input.schoolId,
      applicationInstanceId: input.applicationInstanceId,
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
      studentQuestions: studentSafe,
      answerKeys,
      markingSchemes,
      textbookReferences: structuredClone(e.textbookReferences || []),
      modelProvenance: {},
      approvalHistory: [
        {
          decision: 'approved',
          reviewerId: e.authorizedBy || input.publishedBy,
          reviewerRole: input.publishedByRole,
          notes: input.notes || 'Published',
          timestamp: new Date().toISOString()
        }
      ],
      snapshotSha256: sha,
      publishedBy: input.publishedBy,
      publishedByRole: input.publishedByRole,
      publishedAt: new Date().toISOString()
    };
    this.snapshots.set(snapId, snap);
    e.publicationStatus = 'published';
    e.activeSnapshotId = snapId;
    e.isLocked = true;
    return structuredClone(snap);
  }

  async getPublishedExamSnapshot(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    examId: string,
    options: { includeConfidentialKeys: boolean }
  ): Promise<PublishedExamSnapshotDto | null> {
    for (const s of this.snapshots.values()) {
      if (
        s.tenantId === principal.tenantId &&
        s.applicationInstanceId === applicationInstanceId &&
        s.examConfigurationId === examId
      ) {
        const cloned = structuredClone(s);
        if (!options.includeConfidentialKeys) {
          cloned.answerKeys = undefined;
          cloned.markingSchemes = undefined;
        }
        return cloned;
      }
    }
    return null;
  }

  async recordExamPrintAudit(
    principal: TenantPrincipal,
    input: NonNullable<SchoolAssessmentRepositoryContract['recordExamPrintAudit']> extends (
      p: TenantPrincipal,
      i: infer I
    ) => Promise<unknown>
      ? I
      : never
  ): Promise<{ id: string; printedAt: string }> {
    const entry = { id: crypto.randomUUID(), printedAt: new Date().toISOString(), tenantId: principal.tenantId, ...input };
    this.printAudits.push(entry);
    return { id: entry.id, printedAt: entry.printedAt };
  }

  async recordMarkingSchemeAccessAudit(
    principal: TenantPrincipal,
    input: NonNullable<SchoolAssessmentRepositoryContract['recordMarkingSchemeAccessAudit']> extends (
      p: TenantPrincipal,
      i: infer I
    ) => Promise<unknown>
      ? I
      : never
  ): Promise<void> {
    this.markingSchemeAudits.push({ tenantId: principal.tenantId, ...input });
  }

  async recordAiUsage(
    principal: TenantPrincipal,
    input: Parameters<SchoolAssessmentRepositoryContract['recordAiUsage']>[1]
  ): Promise<void> {
    this.usageRecords.push({
      tenantId: principal.tenantId,
      schoolId: input.schoolId,
      applicationInstanceId: input.applicationInstanceId,
      jobId: input.jobId,
      geminiModel: input.geminiModel,
      promptTokens: input.promptTokens,
      candidatesTokens: input.candidatesTokens,
      totalTokens: input.totalTokens,
      estimatedCostUsd: Number(input.estimatedCostUsd || 0),
      createdAt: new Date()
    });
  }

  async getSchoolAiUsageSummary(
    principal: TenantPrincipal,
    applicationInstanceId: string,
    schoolId: string
  ): Promise<SchoolAiUsageSummaryDto> {
    const rows = this.usageRecords.filter(
      u => u.tenantId === principal.tenantId && u.applicationInstanceId === applicationInstanceId
    );
    return {
      tenantId: principal.tenantId,
      schoolId,
      applicationInstanceId,
      totalJobs: this.jobs.size,
      completedJobs: Array.from(this.jobs.values()).filter(j => j.status === 'completed').length,
      failedJobs: Array.from(this.jobs.values()).filter(j => j.status === 'failed').length,
      totalPromptTokens: rows.reduce((s, r) => s + r.promptTokens, 0),
      totalCandidatesTokens: rows.reduce((s, r) => s + r.candidatesTokens, 0),
      totalTokens: rows.reduce((s, r) => s + r.totalTokens, 0),
      totalEstimatedCostUsd: Number(rows.reduce((s, r) => s + r.estimatedCostUsd, 0).toFixed(6)),
      totalDuplicateRejections: 0,
      byModel: []
    };
  }

  async getSchoolAiQuota(
    principal: TenantPrincipal,
    applicationInstanceId: string
  ): Promise<SchoolAiQuotaDto | null> {
    return this.quotas.get(`${principal.tenantId}:${applicationInstanceId}`) ?? null;
  }

  async getDailyAndMonthlyUsage(
    principal: TenantPrincipal,
    applicationInstanceId: string
  ): Promise<{ dailyTokens: number; monthlyTokens: number; monthlyCostUsd: number; activeJobs: number }> {
    const now = Date.now();
    const dayAgo = now - 24 * 60 * 60 * 1000;
    const monthAgo = now - 31 * 24 * 60 * 60 * 1000;
    let dailyTokens = 0;
    let monthlyTokens = 0;
    let monthlyCostUsd = 0;
    for (const u of this.usageRecords) {
      if (u.tenantId !== principal.tenantId || u.applicationInstanceId !== applicationInstanceId) continue;
      const t = u.createdAt.getTime();
      if (t >= dayAgo) dailyTokens += u.totalTokens;
      if (t >= monthAgo) {
        monthlyTokens += u.totalTokens;
        monthlyCostUsd += u.estimatedCostUsd;
      }
    }
    let activeJobs = 0;
    for (const j of this.jobs.values()) {
      if (
        j.tenantId === principal.tenantId &&
        j.applicationInstanceId === applicationInstanceId &&
        ['queued', 'running', 'validating', 'deduplicating'].includes(j.status)
      ) {
        activeJobs += 1;
      }
    }
    return { dailyTokens, monthlyTokens, monthlyCostUsd, activeJobs };
  }

  async createExamRevision(
    principal: TenantPrincipal,
    input: NonNullable<SchoolAssessmentRepositoryContract['createExamRevision']> extends (
      p: TenantPrincipal,
      i: infer I
    ) => Promise<unknown>
      ? I
      : never
  ): Promise<SchoolExamConfigurationDto> {
    const parent = this.exams.get(input.parentExamId);
    if (!parent || parent.tenantId !== principal.tenantId || parent.applicationInstanceId !== input.applicationInstanceId) {
      throw new SchoolAssessmentError('NOT_FOUND', 'Parent examination not found.', 404);
    }
    const now = new Date().toISOString();
    const nextRev = (parent.revisionNumber || 1) + 1;
    const rev: SchoolExamConfigurationDto = {
      ...structuredClone(parent),
      id: crypto.randomUUID(),
      title: input.title || `${parent.title} (Rev ${nextRev})`,
      durationMinutes: input.durationMinutes ?? parent.durationMinutes,
      instructions: input.instructions || parent.instructions,
      publicationStatus: 'draft',
      activeSnapshotId: null,
      isLocked: false,
      authorizedByPrincipal: false,
      authorizedBy: null,
      authorizedAt: null,
      revisionNumber: nextRev,
      parentExamId: parent.id,
      createdBy: input.createdBy,
      createdAt: now,
      updatedAt: now
    };
    this.exams.set(rev.id, rev);
    return structuredClone(rev);
  }
}

function createTextbookProvider(): TextbookGroundingProvider {
  return {
    async retrieveApprovedTextbookPackage() {
      return structuredClone(SS2_PHYSICS_TEXTBOOK);
    }
  };
}

function makeFakeGeminiClient(
  builder: (callIndex: number) => CandidateGeneratedQuestion[]
): GeminiAssessmentClient {
  let callIndex = 0;
  const transport: GeminiAssessmentTransport = {
    async generateQuestionsJson() {
      const items = builder(callIndex++);
      return {
        rawText: JSON.stringify({
          instructions: ['Answer all questions carefully.'],
          questions: items
        }),
        promptTokens: 350,
        candidatesTokens: 520,
        totalTokens: 870
      };
    }
  };
  return new GeminiAssessmentClient(transport, () => ({ GEMINI_API_KEY: 'test-gemini-key' }));
}

// =============================================================================
// T1: All 11 Canonical Question Types, Bloom Validation, Anti-Defect Guards
// =============================================================================
test('T1: Canonical 11 question types, Bloom validation, placeholder/trivial distractor rejection, and human review requirement', () => {
  assert.equal(ALL_CANONICAL_QUESTION_TYPES.length, 11);

  // 1. Valid true_false question
  const tfResult = validateGeneratedQuestionCandidate(
    {
      questionType: 'true_false',
      topicId: 'topic-ss2-motion',
      learningObjectiveIds: ['lo-ss2-newton-laws'],
      stem: 'True or False: The SI unit of force derived from Newton second law is the Newton.',
      correctAnswer: 'True',
      explanation: 'Force is mass times acceleration, measured in kg*m/s^2 which is the Newton.',
      marks: 1,
      difficulty: 'Easy',
      cognitiveDemand: 'Remembering',
      chapterId: 'ch-ss2-motion',
      sectionId: 'sec-ss2-newton-2'
    },
    SS2_PHYSICS_TEXTBOOK
  );
  assert.equal(tfResult.valid, true, tfResult.errors.join('; '));
  assert.equal(tfResult.validated?.requiresHumanAcademicReview, true);

  // 2. Valid fill_in_the_gap question
  const gapResult = validateGeneratedQuestionCandidate(
    {
      questionType: 'fill_in_the_gap',
      topicId: 'topic-ss2-motion',
      learningObjectiveIds: ['lo-ss2-newton-laws'],
      stem: 'According to Newton second law, force equals the rate of change of _______.',
      correctAnswer: 'momentum',
      explanation: 'F = dp/dt where p is linear momentum.',
      marks: 2,
      difficulty: 'Medium',
      cognitiveDemand: 'Understanding',
      chapterId: 'ch-ss2-motion',
      sectionId: 'sec-ss2-newton-2'
    },
    SS2_PHYSICS_TEXTBOOK
  );
  assert.equal(gapResult.valid, true, gapResult.errors.join('; '));

  // 3. Valid structured question with exact rubric sum
  const structuredResult = validateGeneratedQuestionCandidate(
    {
      questionType: 'structured',
      topicId: 'topic-ss2-motion',
      learningObjectiveIds: ['lo-ss2-momentum'],
      stem: '(a) Define linear momentum. (b) Calculate the momentum of a 6 kg trolley moving at 4 m/s.',
      correctAnswer: '(a) Product of mass and velocity. (b) 24 kg m/s.',
      explanation: 'p = mv = 6 * 4 = 24 kg m/s.',
      markingRubric: [
        { stepDescription: 'Correct definition of linear momentum', marksAwarded: 2 },
        { stepDescription: 'Correct substitution and calculation p = 24 kg m/s', marksAwarded: 3 }
      ],
      marks: 5,
      difficulty: 'Medium',
      cognitiveDemand: 'Applying',
      chapterId: 'ch-ss2-motion',
      sectionId: 'sec-ss2-newton-2'
    },
    SS2_PHYSICS_TEXTBOOK
  );
  assert.equal(structuredResult.valid, true, structuredResult.errors.join('; '));

  // 4. Reject placeholder stem ("TODO")
  const placeholderFail = validateGeneratedQuestionCandidate(
    {
      questionType: 'objective',
      topicId: 'topic-ss2-motion',
      learningObjectiveIds: ['lo-ss2-newton-laws'],
      stem: 'TODO: insert physics momentum question here before exam.',
      options: [
        { key: 'A', text: '10 N' },
        { key: 'B', text: '20 N' },
        { key: 'C', text: '30 N' },
        { key: 'D', text: '40 N' }
      ],
      correctAnswer: 'B',
      explanation: 'Placeholder test explanation for physics.',
      marks: 1,
      difficulty: 'Easy',
      cognitiveDemand: 'Applying',
      chapterId: 'ch-ss2-motion',
      sectionId: 'sec-ss2-newton-2'
    },
    SS2_PHYSICS_TEXTBOOK
  );
  assert.equal(placeholderFail.valid, false);
  assert.ok(placeholderFail.errors.some(e => e.toLowerCase().includes('placeholder')));

  // 5. Reject trivial distractor ("N/A")
  const trivialFail = validateGeneratedQuestionCandidate(
    {
      questionType: 'objective',
      topicId: 'topic-ss2-motion',
      learningObjectiveIds: ['lo-ss2-newton-laws'],
      stem: 'Which physical quantity is measured in Newtons according to Newton second law?',
      options: [
        { key: 'A', text: 'Force' },
        { key: 'B', text: 'Velocity' },
        { key: 'C', text: 'Mass' },
        { key: 'D', text: 'N/A' }
      ],
      correctAnswer: 'A',
      explanation: 'Force is measured in Newtons.',
      marks: 1,
      difficulty: 'Easy',
      cognitiveDemand: 'Remembering',
      chapterId: 'ch-ss2-motion',
      sectionId: 'sec-ss2-newton-2'
    },
    SS2_PHYSICS_TEXTBOOK
  );
  assert.equal(trivialFail.valid, false);
  assert.ok(trivialFail.errors.some(e => e.toLowerCase().includes('trivial')));
});

// =============================================================================
// T2: School AI Quotas & Complete Idempotency Across All Job Statuses
// =============================================================================
test('T2: School AI quota enforcement (429) and complete idempotency replay across job states', async () => {
  const repo = new InMemoryHardenedAssessmentRepo();
  const teacherA = makeActor(TENANT_A, SCHOOL_A, INSTANCE_A, TEACHER_A1, 'teacher', ALL_STAFF_PERMS);
  const noSchemeActor = makeActor(TENANT_A, SCHOOL_A, INSTANCE_A, STUDENT_A1, 'teacher', ['assessments.generate', 'assessments.read']);

  const gemini = makeFakeGeminiClient(callIdx => [
    {
      questionType: 'objective',
      topicId: 'topic-ss2-motion',
      learningObjectiveIds: ['lo-ss2-newton-laws'],
      stem:
        callIdx === 0
          ? 'Calculate the net force required to accelerate a 4 kg block at 5 m/s^2 across a smooth bench.'
          : `Determine the linear momentum of a ${callIdx + 5} kg laboratory trolley moving uniformly at 6 m/s on a horizontal track.`,
      options:
        callIdx === 0
          ? [
              { key: 'A', text: '9 N' },
              { key: 'B', text: '20 N' },
              { key: 'C', text: '15 N' },
              { key: 'D', text: '25 N' }
            ]
          : [
              { key: 'A', text: `${(callIdx + 5) * 4} kg m/s` },
              { key: 'B', text: `${(callIdx + 5) * 6} kg m/s` },
              { key: 'C', text: `${(callIdx + 5) * 8} kg m/s` },
              { key: 'D', text: `${(callIdx + 5) * 10} kg m/s` }
            ],
      correctAnswer: 'B',
      explanation:
        callIdx === 0
          ? 'F = ma = 4 * 5 = 20 N.'
          : `p = mv = ${callIdx + 5} * 6 = ${(callIdx + 5) * 6} kg m/s.`,
      marks: 2,
      difficulty: 'Easy',
      cognitiveDemand: 'Applying',
      chapterId: 'ch-ss2-motion',
      sectionId: 'sec-ss2-newton-2'
    }
  ]);

  const service = new SchoolAssessmentGenerationService(repo, createTextbookProvider(), gemini);

  // 1. Suspended AI quota blocks generation before Gemini call
  repo.quotas.set(`${TENANT_A}:${INSTANCE_A}`, {
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    applicationInstanceId: INSTANCE_A,
    dailyTokenLimit: 100000,
    monthlyTokenLimit: 1000000,
    monthlyCostCapUsd: 25,
    maxConcurrentJobs: 3,
    isSuspended: true,
    suspensionReason: 'Unpaid AI usage invoice'
  });

  await assert.rejects(
    () =>
      service.generateSchoolQuestions(teacherA, {
        subjectReferenceId: 'nerdc-physics',
        classGradeName: 'SS 2',
        topicReferenceIds: ['topic-ss2-motion'],
        questionType: 'objective',
        count: 1,
        idempotencyKey: 'quota-suspended-1'
      }),
    (err: unknown) => err instanceof SchoolAssessmentError && err.code === 'AI_QUOTA_EXCEEDED' && err.statusCode === 429
  );

  // 2. Lift suspension with tight daily token quota -> first call succeeds, second exceeds daily limit
  repo.quotas.set(`${TENANT_A}:${INSTANCE_A}`, {
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    applicationInstanceId: INSTANCE_A,
    dailyTokenLimit: 500,
    monthlyTokenLimit: 1000000,
    monthlyCostCapUsd: 25,
    maxConcurrentJobs: 3,
    isSuspended: false,
    suspensionReason: null
  });

  const firstRun = await service.generateSchoolQuestions(teacherA, {
    subjectReferenceId: 'nerdc-physics',
    classGradeName: 'SS 2',
    topicReferenceIds: ['topic-ss2-motion'],
    questionType: 'objective',
    count: 1,
    idempotencyKey: 'idem-q-001'
  });
  assert.equal(firstRun.questions.length, 1);

  // Idempotent replay bypasses Gemini and quota, returns exact persisted job & questions
  const replayRun = await service.generateSchoolQuestions(teacherA, {
    subjectReferenceId: 'nerdc-physics',
    classGradeName: 'SS 2',
    topicReferenceIds: ['topic-ss2-motion'],
    questionType: 'objective',
    count: 1,
    idempotencyKey: 'idem-q-001'
  });
  assert.equal(replayRun.job.id, firstRun.job.id);
  assert.equal(replayRun.questions.length, 1);

  // New idempotency key fails with AI_QUOTA_EXCEEDED (870 > 500 daily limit)
  await assert.rejects(
    () =>
      service.generateSchoolQuestions(teacherA, {
        subjectReferenceId: 'nerdc-physics',
        classGradeName: 'SS 2',
        topicReferenceIds: ['topic-ss2-motion'],
        questionType: 'objective',
        count: 1,
        idempotencyKey: 'idem-q-002-over-quota'
      }),
    (err: unknown) => err instanceof SchoolAssessmentError && err.code === 'AI_QUOTA_EXCEEDED' && err.statusCode === 429
  );

  // 3. In-flight idempotency key returns 409 CONFLICT
  const inFlight = await repo.createGenerationJob(teacherA.tenant, {
    schoolId: SCHOOL_A,
    applicationInstanceId: INSTANCE_A,
    idempotencyKey: 'inflight-key',
    correlationId: crypto.randomUUID(),
    jobKind: 'school_questions',
    subjectReferenceId: 'nerdc-physics',
    classGradeName: 'SS 2',
    curriculumVersionId: 'NERDC-SS-2024',
    topicReferenceIds: ['topic-ss2-motion'],
    requestPayload: {},
    maxAttempts: 3,
    requestedBy: TEACHER_A1,
    requestedByRole: 'teacher'
  });
  await repo.updateGenerationJob(teacherA.tenant, INSTANCE_A, inFlight.id, { status: 'running' });

  await assert.rejects(
    () =>
      service.generateSchoolQuestions(teacherA, {
        subjectReferenceId: 'nerdc-physics',
        classGradeName: 'SS 2',
        topicReferenceIds: ['topic-ss2-motion'],
        questionType: 'objective',
        count: 1,
        idempotencyKey: 'inflight-key'
      }),
    (err: unknown) => err instanceof SchoolAssessmentError && err.code === 'CONFLICT' && err.statusCode === 409
  );

  // 4. Assessment replay includes markingScheme ONLY when actor has assessments.marking_scheme.read
  repo.quotas.delete(`${TENANT_A}:${INSTANCE_A}`);
  const examGen = await service.generateSchoolAssessment(teacherA, {
    title: 'SS2 Physics Quiz',
    assessmentCategory: 'classroom_test',
    subjectReferenceId: 'nerdc-physics',
    classGradeName: 'SS 2',
    term: 'First Term',
    academicSession: '2026/2027',
    durationMinutes: 20,
    objectiveCount: 1,
    theoryCount: 0,
    idempotencyKey: 'idem-exam-001'
  });
  assert.equal(examGen.markingScheme.length, 1);

  const staffReplay = await service.generateSchoolAssessment(teacherA, {
    title: 'SS2 Physics Quiz',
    assessmentCategory: 'classroom_test',
    subjectReferenceId: 'nerdc-physics',
    classGradeName: 'SS 2',
    term: 'First Term',
    academicSession: '2026/2027',
    durationMinutes: 20,
    objectiveCount: 1,
    theoryCount: 0,
    idempotencyKey: 'idem-exam-001'
  });
  assert.equal(staffReplay.markingScheme.length, 1);

  const noSchemeReplay = await service.generateSchoolAssessment(noSchemeActor, {
    title: 'SS2 Physics Quiz',
    assessmentCategory: 'classroom_test',
    subjectReferenceId: 'nerdc-physics',
    classGradeName: 'SS 2',
    term: 'First Term',
    academicSession: '2026/2027',
    durationMinutes: 20,
    objectiveCount: 1,
    theoryCount: 0,
    idempotencyKey: 'idem-exam-001'
  });
  assert.equal(noSchemeReplay.markingScheme.length, 0);
});

// =============================================================================
// T3: Checkpointed Job Recovery & Resumption Without Duplicates
// =============================================================================
test('T3: Interrupted checkpointed job transitions to recoverable and resumes remaining questions cleanly', async () => {
  const repo = new InMemoryHardenedAssessmentRepo();
  const teacherA = makeActor(TENANT_A, SCHOOL_A, INSTANCE_A, TEACHER_A1, 'teacher', ALL_STAFF_PERMS);

  const job = await repo.createGenerationJob(teacherA.tenant, {
    schoolId: SCHOOL_A,
    applicationInstanceId: INSTANCE_A,
    idempotencyKey: 'checkpoint-resume-1',
    correlationId: crypto.randomUUID(),
    jobKind: 'school_questions',
    subjectReferenceId: 'nerdc-physics',
    classGradeName: 'SS 2',
    curriculumVersionId: 'NERDC-SS-2024',
    topicReferenceIds: ['topic-ss2-motion'],
    requestPayload: {
      subjectReferenceId: 'nerdc-physics',
      classGradeName: 'SS 2',
      topicReferenceIds: ['topic-ss2-motion'],
      questionType: 'objective',
      count: 2,
      marksPerQuestion: 2
    },
    maxAttempts: 4,
    requestedBy: TEACHER_A1,
    requestedByRole: 'teacher'
  });

  const validated1 = validateGeneratedQuestionCandidate(
    {
      questionType: 'objective',
      topicId: 'topic-ss2-motion',
      learningObjectiveIds: ['lo-ss2-newton-laws'],
      stem: 'A 3 kg object accelerates at 6 m/s^2 on a frictionless surface. What is the applied net force?',
      options: [
        { key: 'A', text: '9 N' },
        { key: 'B', text: '18 N' },
        { key: 'C', text: '24 N' },
        { key: 'D', text: '36 N' }
      ],
      correctAnswer: 'B',
      explanation: 'F = ma = 3 * 6 = 18 N.',
      marks: 2,
      difficulty: 'Easy',
      cognitiveDemand: 'Applying',
      chapterId: 'ch-ss2-motion',
      sectionId: 'sec-ss2-newton-2'
    },
    SS2_PHYSICS_TEXTBOOK
  );
  assert.equal(validated1.valid, true, validated1.errors.join('; '));

  const [persisted1] = await repo.persistGeneratedQuestions(teacherA.tenant, {
    schoolId: SCHOOL_A,
    applicationInstanceId: INSTANCE_A,
    jobId: job.id,
    subjectReferenceId: 'nerdc-physics',
    classGradeName: 'SS 2',
    curriculumVersionId: 'NERDC-SS-2024',
    assessmentTier: 'high_stakes_exam',
    geminiModel: 'gemini-4-hydrogen',
    promptNonce: 'nonce-1',
    createdBy: TEACHER_A1,
    candidates: [validated1.validated!]
  });

  await repo.updateGenerationJob(teacherA.tenant, INSTANCE_A, job.id, {
    status: 'running',
    preservedQuestionIds: [persisted1.id],
    checkpointState: { remainingCount: 1, persistedCount: 1 },
    lastCheckpointAt: new Date(Date.now() - 20 * 60 * 1000).toISOString()
  });
  repo.jobs.get(job.id)!.updatedAt = new Date(Date.now() - 20 * 60 * 1000).toISOString();

  const recoveredJobs = await repo.recoverInterruptedJobs(
    teacherA.tenant,
    INSTANCE_A,
    new Date(Date.now() - 15 * 60 * 1000).toISOString()
  );
  assert.equal(recoveredJobs.length, 1);
  assert.equal(repo.jobs.get(job.id)?.status, 'recoverable');

  const gemini = makeFakeGeminiClient(() => [
    {
      questionType: 'objective',
      topicId: 'topic-ss2-motion',
      learningObjectiveIds: ['lo-ss2-momentum'],
      stem: 'A trolley of mass 5 kg travels at 8 m/s along a straight track. Calculate its linear momentum.',
      options: [
        { key: 'A', text: '13 kg m/s' },
        { key: 'B', text: '30 kg m/s' },
        { key: 'C', text: '40 kg m/s' },
        { key: 'D', text: '64 kg m/s' }
      ],
      correctAnswer: 'C',
      explanation: 'p = mv = 5 * 8 = 40 kg m/s.',
      marks: 2,
      difficulty: 'Medium',
      cognitiveDemand: 'Applying',
      chapterId: 'ch-ss2-motion',
      sectionId: 'sec-ss2-newton-2'
    }
  ]);

  const service = new SchoolAssessmentGenerationService(repo, createTextbookProvider(), gemini);
  const resumed = await service.resumeGenerationJob(teacherA, job.id);
  assert.equal(resumed.job.status, 'awaiting_review');
  assert.equal(resumed.preservedQuestions.length, 1);
  assert.equal(resumed.newlyGeneratedQuestions.length, 1);
  assert.equal(resumed.job.resumedCount, 1);
  assert.equal(resumed.preservedQuestions[0].id, persisted1.id);
});

// =============================================================================
// T4: 11-Point Exam Composition Validation & Deterministic Grading
// =============================================================================
test('T4: 11-point validateExamComposition catches all deficiencies and deterministic Nigerian grading works', () => {
  const invalidResult = validateExamComposition({
    tenantId: TENANT_A,
    applicationInstanceId: INSTANCE_A,
    title: '',
    subjectReferenceId: 'nerdc-physics',
    classGradeName: 'SS 2',
    term: 'First Term',
    academicSession: '2026/2027',
    durationMinutes: 0,
    expectedTotalMarks: 20,
    passMark: 120,
    expectedQuestionCount: 5,
    requiredQuestionTypeCounts: { mcq: 3, theory: 2 },
    requiredTopicIds: ['topic-ss2-motion', 'topic-ss2-energy'],
    selectedQuestionIds: ['q-1', 'q-1'],
    loadedQuestions: [
      {
        id: 'q-1',
        tenantId: TENANT_A,
        applicationInstanceId: INSTANCE_A,
        subjectReferenceId: 'nerdc-physics',
        classGradeName: 'SS 2',
        topicReferenceId: 'topic-ss2-motion',
        questionType: 'mcq',
        stem: 'State the SI unit of linear momentum for an SS 2 Physics class.',
        marks: 2,
        reviewStatus: 'pending_review',
        archivedAt: null,
        sourceType: 'manual_teacher',
        difficulty: 'Easy',
        cognitiveDemand: 'Remembering'
      }
    ]
  });

  assert.equal(invalidResult.valid, false);
  const codes = new Set(invalidResult.deficiencies.map(d => d.code));
  assert.ok(codes.has('MISSING_METADATA'));
  assert.ok(codes.has('INVALID_DURATION'));
  assert.ok(codes.has('INVALID_PASS_MARK'));
  assert.ok(codes.has('DUPLICATE_QUESTIONS'));
  assert.ok(codes.has('QUESTION_COUNT_MISMATCH'));
  assert.ok(codes.has('TOTAL_MARKS_MISMATCH'));
  assert.ok(codes.has('MISSING_REQUIRED_TOPICS'));

  // Deterministic WAEC/Nigerian grading scale verification
  assert.equal(computeDeterministicGrade({ totalScore: 82, maxScore: 100 }).gradeLetter, 'A1');
  assert.equal(computeDeterministicGrade({ totalScore: 66, maxScore: 100 }).gradeLetter, 'B3');
  assert.equal(computeDeterministicGrade({ totalScore: 62, maxScore: 100 }).gradeLetter, 'C4');
  assert.equal(computeDeterministicGrade({ totalScore: 35, maxScore: 100 }).gradeLetter, 'F9');
  assert.equal(computeDeterministicGrade({ totalScore: 35, maxScore: 100 }).passed, false);
});

// =============================================================================
// T5: Separation of Duties & Post-Publication Revisioning (Immutable Snapshot)
// =============================================================================
test('T5: Creator cannot self-approve exam (403 SoD) and post-publication revision creates draft v2 without mutating snapshot v1', async () => {
  const repo = new InMemoryHardenedAssessmentRepo();
  const teacherA = makeActor(TENANT_A, SCHOOL_A, INSTANCE_A, TEACHER_A1, 'teacher', ALL_STAFF_PERMS);
  const principalA = makeActor(TENANT_A, SCHOOL_A, INSTANCE_A, PRINCIPAL_A, 'principal', ALL_STAFF_PERMS);

  const gemini = makeFakeGeminiClient(() => [
    {
      questionType: 'objective',
      topicId: 'topic-ss2-motion',
      learningObjectiveIds: ['lo-ss2-newton-laws'],
      stem: 'A force of 30 N acts on a 6 kg crate. What acceleration is produced?',
      options: [
        { key: 'A', text: '3 m/s^2' },
        { key: 'B', text: '5 m/s^2' },
        { key: 'C', text: '6 m/s^2' },
        { key: 'D', text: '18 m/s^2' }
      ],
      correctAnswer: 'B',
      explanation: 'a = F / m = 30 / 6 = 5 m/s^2.',
      marks: 5,
      difficulty: 'Easy',
      cognitiveDemand: 'Applying',
      chapterId: 'ch-ss2-motion',
      sectionId: 'sec-ss2-newton-2'
    }
  ]);

  const service = new SchoolAssessmentGenerationService(repo, createTextbookProvider(), gemini);
  const generated = await service.generateSchoolAssessment(teacherA, {
    title: 'SS2 Physics Terminal Examination',
    assessmentCategory: 'end_of_term_exam',
    subjectReferenceId: 'nerdc-physics',
    classGradeName: 'SS 2',
    term: 'First Term',
    academicSession: '2026/2027',
    durationMinutes: 60,
    objectiveCount: 1,
    theoryCount: 0,
    idempotencyKey: 'sod-exam-1'
  });

  repo.approveQuestionForTest(generated.questions[0].id);

  await service.reviewExam(teacherA, generated.exam.id, 'submitted', 'Ready for principal review');

  // Creator attempting to self-approve fails with 403 SEPARATION_OF_DUTIES_VIOLATION
  await assert.rejects(
    () => service.reviewExam(teacherA, generated.exam.id, 'approved', 'Self approving'),
    (err: unknown) =>
      err instanceof SchoolAssessmentError &&
      err.code === 'SEPARATION_OF_DUTIES_VIOLATION' &&
      err.statusCode === 403
  );

  // Distinct reviewer (Principal A) approves and publishes immutable snapshot
  const approved = await service.reviewExam(principalA, generated.exam.id, 'approved', 'Verified by Principal');
  assert.equal(approved.publicationStatus, 'approved');

  const snapshotV1 = await service.publishExamSnapshot(principalA, generated.exam.id, 'Official publication');
  assert.equal(snapshotV1.publicationStatus, 'published');
  const originalSha = snapshotV1.snapshotSha256;

  // Post-publication revision creates draft Revision 2 without altering Snapshot v1
  const revision2 = await service.createExamRevision(principalA, generated.exam.id, {
    title: 'SS2 Physics Terminal Examination (Supplementary)'
  });
  assert.equal(revision2.publicationStatus, 'draft');
  assert.equal(revision2.revisionNumber, 2);
  assert.equal(revision2.parentExamId, generated.exam.id);
  assert.equal(revision2.activeSnapshotId, null);

  const fetchedSnap = await repo.getPublishedExamSnapshot(principalA.tenant, INSTANCE_A, generated.exam.id, {
    includeConfidentialKeys: false
  });
  assert.equal(fetchedSnap?.snapshotSha256, originalSha);
});

// =============================================================================
// T6: SQL Column Contract Verification (Print & Marking Scheme Audits) & Migration 097
// =============================================================================
test('T6: PostgresSchoolAssessmentRepository audit SQL matches Migrations 005/067 and Migration 097 enforces Forced RLS on 22 tables', async () => {
  const executedQueries: Array<{ sql: string; values: unknown[] }> = [];
  const mockClient: DatabaseClient = {
    async query<R extends QueryResultRow = QueryResultRow>(
      sql: string,
      values?: unknown[]
    ): Promise<QueryResult<R>> {
      const trimmed = sql.trim();
      executedQueries.push({ sql: trimmed, values: values || [] });
      if (trimmed.includes('RETURNING id, printed_at')) {
        return {
          rows: [{ id: crypto.randomUUID(), printed_at: new Date().toISOString() } as unknown as R],
          rowCount: 1,
          command: 'INSERT',
          oid: 0,
          fields: []
        };
      }
      return { rows: [], rowCount: 1, command: 'INSERT', oid: 0, fields: [] };
    },
    release() {}
  };
  const mockPool: DatabasePool = {
    async connect() {
      return mockClient;
    },
    async query<R extends QueryResultRow = QueryResultRow>(
      sql: string,
      values?: unknown[]
    ): Promise<QueryResult<R>> {
      return mockClient.query<R>(sql, values);
    },
    async end() {},
    on() {
      return this;
    }
  };

  const pgRepo = new PostgresSchoolAssessmentRepository(mockPool);
  const tenant = buildTestTenantPrincipal(TENANT_A, PRINCIPAL_A, 'principal');

  await pgRepo.recordExamPrintAudit(tenant, {
    schoolId: SCHOOL_A,
    applicationInstanceId: INSTANCE_A,
    examConfigurationId: crypto.randomUUID(),
    snapshotId: crypto.randomUUID(),
    snapshotVersion: 1,
    snapshotSha256: sha256Hex('snap-v1'),
    paperVariant: 'A',
    includeOmrSheet: true,
    printedBy: PRINCIPAL_A,
    printedByRole: 'principal'
  });

  const printInsert = executedQueries.find(q => q.sql.includes('INSERT INTO production.instance_exam_print_audits'));
  assert.ok(printInsert, 'Expected instance_exam_print_audits INSERT');
  assert.ok(printInsert.sql.includes('exam_snapshot_id'));
  assert.ok(printInsert.sql.includes('include_omr'));
  assert.ok(printInsert.sql.includes('branding_json'));
  assert.ok(printInsert.sql.includes('actor_user_id'));
  assert.ok(printInsert.sql.includes('actor_role'));
  assert.ok(!printInsert.sql.includes('printed_by'), 'Must not reference nonexistent printed_by column');

  await pgRepo.recordMarkingSchemeAccessAudit(tenant, {
    schoolId: SCHOOL_A,
    applicationInstanceId: INSTANCE_A,
    examConfigurationId: crypto.randomUUID(),
    snapshotId: crypto.randomUUID(),
    actorUserId: PRINCIPAL_A,
    actorRole: 'principal'
  });

  const msInsert = executedQueries.find(q => q.sql.includes('INSERT INTO production.audit_events'));
  assert.ok(msInsert, 'Expected production.audit_events INSERT');
  assert.ok(msInsert.sql.includes('tenant_id, actor_subject, action, details'));

  // Verify Migration 097 SQL contains Forced RLS and append-only score audit triggers
  const m097 = fs.readFileSync(
    path.resolve(process.cwd(), 'src/db/migrations/097_examination_production_readiness_hardening.sql'),
    'utf8'
  );
  assert.ok(m097.includes('ENABLE ROW LEVEL SECURITY'));
  assert.ok(m097.includes('FORCE ROW LEVEL SECURITY'));
  assert.ok(m097.includes("verified_authorization_context_kind() = ''tenant''"));
  assert.ok(m097.includes('production.exam_result_records'));
  assert.ok(m097.includes('production.exam_result_score_audit_logs'));
  assert.ok(m097.includes('production.exam_result_appeals'));
  assert.ok(m097.includes('production.instance_assessment_ai_quotas'));
  assert.ok(m097.includes('BEFORE UPDATE OR DELETE ON production.exam_result_score_audit_logs'));
});

// =============================================================================
// T7: CBT Security Remediation (Duplicate Attempt, Invigilator RBAC, Student Draft Hiding, Auto-Grading, Anti-Tampering)
// =============================================================================
test('T7: CBT blocks post-submission re-attempt, enforces invigilator RBAC & instance scope, hides drafts from students, auto-grades TF/gap, and rejects tenant tampering', async () => {
  // 1. Tenant/school/instance tampering rejection
  const spoofCheck = checkNoExaminationTenantTampering(
    {
      headers: { 'x-tenant-id': TENANT_B },
      query: {},
      body: { schoolId: SCHOOL_B }
    } as unknown as Parameters<typeof checkNoExaminationTenantTampering>[0],
    { tenantId: TENANT_A, applicationInstanceId: INSTANCE_A, schoolId: SCHOOL_A }
  );
  assert.equal(spoofCheck.valid, false);

  // 2. CBT runtime checks
  const { pool } = createMockReusableFeaturesPool();
  await new FeatureLifecycleService(pool).provisionFeatureBundleForInstance(buildTestPlatformPrincipal(), {
    tenantId: TENANT_A,
    applicationInstanceId: INSTANCE_A,
    schoolId: SCHOOL_A,
    selectedFeatures: ['secure_cbt_lockdown']
  });

  const cbt = new SecureCbtLockdownService(pool);
  const teacherA = buildTestTenantPrincipal(TENANT_A, TEACHER_A1, 'teacher');
  const principalA = buildTestTenantPrincipal(TENANT_A, PRINCIPAL_A, 'principal');
  const studentA1 = buildTestTenantPrincipal(TENANT_A, STUDENT_A1, 'student');

  const exam = await cbt.createExam(teacherA, {
    applicationInstanceId: INSTANCE_A,
    schoolId: SCHOOL_A,
    title: 'SS2 Physics CBT Remediation Check',
    subjectId: 'nerdc-physics',
    subjectName: 'Physics',
    academicSession: '2026/2027',
    term: 'First Term',
    durationMinutes: 30,
    passMark: 50,
    scheduledStartAt: new Date(Date.now() - 60_000).toISOString(),
    scheduledEndAt: new Date(Date.now() + 3600_000).toISOString(),
    questions: [
      { id: 'q-tf', prompt: 'Force is measured in Newtons.', questionType: 'true_false', options: ['True', 'False'], correctOption: 'True', marks: 5 },
      { id: 'q-gap', prompt: 'Rate of change of momentum is _______.', questionType: 'fill_in_the_gap', correctOption: 'Force', marks: 5 }
    ],
    eligibleStudentIds: [STUDENT_A1],
    requiresDualApproval: true
  });

  // Student listExams MUST NOT see pending_dual_approval exam
  const studentListBefore = await cbt.listExams(studentA1, INSTANCE_A);
  assert.equal(studentListBefore.length, 0);

  // Staff CAN see pending_dual_approval exam
  const staffListBefore = await cbt.listExams(teacherA, INSTANCE_A);
  assert.equal(staffListBefore.length, 1);

  // Dual approve
  await cbt.approveAndReleaseExam(teacherA, { applicationInstanceId: INSTANCE_A, examId: exam.id, decision: 'approved' });
  await cbt.approveAndReleaseExam(principalA, { applicationInstanceId: INSTANCE_A, examId: exam.id, decision: 'approved' });

  // Student now sees published exam
  const studentListAfter = await cbt.listExams(studentA1, INSTANCE_A);
  assert.equal(studentListAfter.length, 1);

  // Start session
  const session = await cbt.startOrResumeCandidateSession(studentA1, {
    applicationInstanceId: INSTANCE_A,
    examId: exam.id,
    studentId: STUDENT_A1,
    deviceFingerprint: 'kiosk-a1'
  });

  // Student CANNOT invoke listInvigilatorSessions or invigilatorAction
  await assert.rejects(
    () => cbt.listInvigilatorSessions(studentA1, INSTANCE_A, exam.id),
    (err: unknown) => err instanceof CbtLockdownError && err.code === 'FORBIDDEN' && err.httpStatus === 403
  );
  await assert.rejects(
    () =>
      cbt.invigilatorAction(studentA1, {
        applicationInstanceId: INSTANCE_A,
        sessionId: session.sessionId,
        actionType: 'extend_time',
        extraMinutes: 90,
        reason: 'Self-extending exam time'
      }),
    (err: unknown) => err instanceof CbtLockdownError && err.code === 'FORBIDDEN' && err.httpStatus === 403
  );

  // Save True/False & Fill-in-the-gap (case-insensitive normalization)
  await cbt.autosaveAnswer(studentA1, {
    applicationInstanceId: INSTANCE_A,
    sessionId: session.sessionId,
    sessionToken: session.sessionToken,
    questionId: 'q-tf',
    selectedOption: 'true',
    clientSequence: 1
  });
  await cbt.autosaveAnswer(studentA1, {
    applicationInstanceId: INSTANCE_A,
    sessionId: session.sessionId,
    sessionToken: session.sessionToken,
    questionId: 'q-gap',
    writtenResponse: '  force  ',
    clientSequence: 2
  });

  const sub = await cbt.submitSession(studentA1, {
    applicationInstanceId: INSTANCE_A,
    sessionId: session.sessionId,
    sessionToken: session.sessionToken,
    idempotencyKey: 'tf-gap-submit-1'
  });
  assert.equal(sub.objectiveScore, 10, 'Both true_false and normalized fill_in_the_gap must auto-grade');

  // Re-attempt after submission MUST fail with 409 CONFLICT
  await assert.rejects(
    () =>
      cbt.startOrResumeCandidateSession(studentA1, {
        applicationInstanceId: INSTANCE_A,
        examId: exam.id,
        studentId: STUDENT_A1,
        deviceFingerprint: 'kiosk-a1'
      }),
    (err: unknown) => err instanceof CbtLockdownError && err.code === 'CONFLICT' && err.httpStatus === 409
  );
});

// =============================================================================
// T8: Full 20-Step Multi-School A & B End-to-End Acceptance Workflow + Adversarial Cross-Tenant Isolation
// =============================================================================
test('T8: Full Multi-School (School A & School B) 20-step examination lifecycle with privacy-preserving uniqueness, staged marking/moderation/SoD/publication, appeals, and strict cross-school isolation', async () => {
  const assessmentRepo = new InMemoryHardenedAssessmentRepo();
  const { pool: cbtPool, state: cbtState } = createMockReusableFeaturesPool();

  // Provision CBT for BOTH School A and School B
  const featureService = new FeatureLifecycleService(cbtPool);
  await featureService.provisionFeatureBundleForInstance(buildTestPlatformPrincipal(), {
    tenantId: TENANT_A,
    applicationInstanceId: INSTANCE_A,
    schoolId: SCHOOL_A,
    selectedFeatures: ['secure_cbt_lockdown']
  });
  await featureService.provisionFeatureBundleForInstance(buildTestPlatformPrincipal(), {
    tenantId: TENANT_B,
    applicationInstanceId: INSTANCE_B,
    schoolId: SCHOOL_B,
    selectedFeatures: ['secure_cbt_lockdown']
  });

  const cbtService = new SecureCbtLockdownService(cbtPool);

  // Actors for School A & School B
  const teacherA = makeActor(TENANT_A, SCHOOL_A, INSTANCE_A, TEACHER_A1, 'teacher', ALL_STAFF_PERMS);
  const principalA = makeActor(TENANT_A, SCHOOL_A, INSTANCE_A, PRINCIPAL_A, 'principal', ALL_STAFF_PERMS);
  const studentAActor = makeActor(TENANT_A, SCHOOL_A, INSTANCE_A, STUDENT_A1, 'student', ['assessments.read']);
  const teacherB = makeActor(TENANT_B, SCHOOL_B, INSTANCE_B, TEACHER_B1, 'teacher', ALL_STAFF_PERMS);
  const principalB = makeActor(TENANT_B, SCHOOL_B, INSTANCE_B, PRINCIPAL_B, 'principal', ALL_STAFF_PERMS);

  const cbtTeacherA = buildTestTenantPrincipal(TENANT_A, TEACHER_A1, 'teacher');
  const cbtModeratorA = buildTestTenantPrincipal(TENANT_A, MODERATOR_A, 'hod');
  const cbtPrincipalA = buildTestTenantPrincipal(TENANT_A, PRINCIPAL_A, 'principal');
  const cbtStudentA1 = buildTestTenantPrincipal(TENANT_A, STUDENT_A1, 'student');
  const cbtStudentA2 = buildTestTenantPrincipal(TENANT_A, STUDENT_A2, 'student');
  const cbtTeacherB = buildTestTenantPrincipal(TENANT_B, TEACHER_B1, 'teacher');
  const cbtPrincipalB = buildTestTenantPrincipal(TENANT_B, PRINCIPAL_B, 'principal');
  const cbtStudentB1 = buildTestTenantPrincipal(TENANT_B, STUDENT_B1, 'student');

  // Step 1: Curated seed dataset & bulk CSV import validation (formula sanitization + canonical types)
  const availableDatasets = listCuratedSampleDatasets();
  assert.ok(availableDatasets.length > 0);
  const dataset = loadCuratedSampleExamDataset();
  assert.ok(dataset.items.length > 0);

  const bulkParsed = parseAndValidateBulkImport({
    format: 'csv',
    fileName: 'school-a-physics.csv',
    content: [
      'subjectReferenceId,classGradeName,topicReferenceId,questionType,stem,optionsJson,correctAnswer,explanation,marks,difficulty',
      'nerdc-physics,SS 2,topic-ss2-motion,true_false,"=HYPERLINK(""http://evil.example"") Force is measured in Newtons.","[{""key"":""A"",""text"":""True""},{""key"":""B"",""text"":""False""}]",True,SI unit is Newton,2,Easy'
    ].join('\n')
  });
  assert.equal(bulkParsed.validRows, 1);
  assert.ok(bulkParsed.formulaSanitizationsCount >= 1);

  // Step 2: AI Generation for School A and School B with Cross-School Uniqueness Enforcement
  const gemini = makeFakeGeminiClient(callIdx => {
    if (callIdx === 0) {
      return [
        {
          questionType: 'objective',
          topicId: 'topic-ss2-motion',
          learningObjectiveIds: ['lo-ss2-newton-laws'],
          stem: 'A cargo van of mass 12 kg experiences an acceleration of 4 m/s^2 on Lagos highway. Calculate the net force.',
          options: [
            { key: 'A', text: '16 N' },
            { key: 'B', text: '48 N' },
            { key: 'C', text: '36 N' },
            { key: 'D', text: '64 N' }
          ],
          correctAnswer: 'B',
          explanation: 'F = ma = 12 * 4 = 48 N.',
          marks: 5,
          difficulty: 'Easy',
          cognitiveDemand: 'Applying',
          chapterId: 'ch-ss2-motion',
          sectionId: 'sec-ss2-newton-2'
        },
        {
          questionType: 'theory',
          topicId: 'topic-ss2-motion',
          learningObjectiveIds: ['lo-ss2-momentum'],
          stem: 'State the principle of conservation of linear momentum and illustrate with a two-trolley collision.',
          correctAnswer: 'Total momentum before collision equals total momentum after collision in an isolated system.',
          explanation: 'm1u1 + m2u2 = m1v1 + m2v2 when no external force acts.',
          markingRubric: [
            { stepDescription: 'Accurate statement of conservation principle', marksAwarded: 3 },
            { stepDescription: 'Isolated system condition and collision equation', marksAwarded: 2 }
          ],
          marks: 5,
          difficulty: 'Medium',
          cognitiveDemand: 'Understanding',
          chapterId: 'ch-ss2-motion',
          sectionId: 'sec-ss2-newton-2'
        }
      ];
    }
    if (callIdx === 1) {
      // School B first attempt duplicates School A Q1 -> MUST be rejected without leaking School A text
      return [
        {
          questionType: 'objective',
          topicId: 'topic-ss2-motion',
          learningObjectiveIds: ['lo-ss2-newton-laws'],
          stem: 'A cargo van of mass 12 kg experiences an acceleration of 4 m/s^2 on Lagos highway. Calculate the net force.',
          options: [
            { key: 'A', text: '16 N' },
            { key: 'B', text: '48 N' },
            { key: 'C', text: '36 N' },
            { key: 'D', text: '64 N' }
          ],
          correctAnswer: 'B',
          explanation: 'F = ma = 48 N.',
          marks: 10,
          difficulty: 'Easy',
          cognitiveDemand: 'Applying',
          chapterId: 'ch-ss2-motion',
          sectionId: 'sec-ss2-newton-2'
        }
      ];
    }
    // School B regeneration returns genuinely distinct question
    return [
      {
        questionType: 'objective',
        topicId: 'topic-ss2-motion',
        learningObjectiveIds: ['lo-ss2-momentum'],
        stem: 'An Abuja commuter bus of mass 2000 kg slows from 20 m/s to rest in 10 seconds. Determine the average braking force.',
        options: [
          { key: 'A', text: '2000 N' },
          { key: 'B', text: '4000 N' },
          { key: 'C', text: '6000 N' },
          { key: 'D', text: '8000 N' }
        ],
        correctAnswer: 'B',
        explanation: 'a = -2 m/s^2, |F| = 2000 * 2 = 4000 N.',
        marks: 10,
        difficulty: 'Medium',
        cognitiveDemand: 'Applying',
        chapterId: 'ch-ss2-motion',
        sectionId: 'sec-ss2-newton-2'
      }
    ];
  });

  const assessmentService = new SchoolAssessmentGenerationService(assessmentRepo, createTextbookProvider(), gemini);

  // School A generates assessment
  const examA = await assessmentService.generateSchoolAssessment(teacherA, {
    title: 'School A SS2 Physics First Term Exam',
    assessmentCategory: 'end_of_term_exam',
    subjectReferenceId: 'nerdc-physics',
    classGradeName: 'SS 2',
    term: 'First Term',
    academicSession: '2026/2027',
    durationMinutes: 60,
    objectiveCount: 1,
    theoryCount: 1,
    idempotencyKey: 'e2e-school-a-exam'
  });
  assert.equal(examA.questions.length, 2);

  // School B generates assessment — duplicate of School A rejected silently, regenerated cleanly!
  const examB = await assessmentService.generateSchoolAssessment(teacherB, {
    title: 'School B SS2 Physics First Term Exam',
    assessmentCategory: 'end_of_term_exam',
    subjectReferenceId: 'nerdc-physics',
    classGradeName: 'SS 2',
    term: 'First Term',
    academicSession: '2026/2027',
    durationMinutes: 45,
    objectiveCount: 1,
    theoryCount: 0,
    idempotencyKey: 'e2e-school-b-exam'
  });
  assert.equal(examB.questions.length, 1);
  assert.ok(examB.uniquenessReport.duplicateRejections >= 1, 'Cross-school duplicate must be rejected');
  assert.notEqual(examB.questions[0].stem, examA.questions[0].stem);

  // Step 3: Approve questions, validate 11-point composition, enforce SoD review & publish immutable snapshots
  for (const q of examA.questions) assessmentRepo.approveQuestionForTest(q.id);
  for (const q of examB.questions) assessmentRepo.approveQuestionForTest(q.id);

  const compA = await assessmentService.validateExamCompositionForExam(principalA, examA.exam.id, {
    expectedQuestionCount: 2
  });
  assert.equal(compA.valid, true, JSON.stringify(compA.deficiencies));

  await assessmentService.reviewExam(teacherA, examA.exam.id, 'submitted', 'Submit School A exam');
  await assessmentService.reviewExam(principalA, examA.exam.id, 'approved', 'Principal A approved');
  const snapA = await assessmentService.publishExamSnapshot(principalA, examA.exam.id, 'Published A');

  await assessmentService.reviewExam(teacherB, examB.exam.id, 'submitted', 'Submit School B exam');
  await assessmentService.reviewExam(principalB, examB.exam.id, 'approved', 'Principal B approved');
  const snapB = await assessmentService.publishExamSnapshot(principalB, examB.exam.id, 'Published B');

  // Step 4: Printable exam paper & confidential marking scheme RBAC
  const printableA = await assessmentService.getPrintableExamPaper(principalA, examA.exam.id, {
    paperVariant: 'A',
    includeOmrSheet: true,
    schoolName: 'School A College'
  });
  assert.equal(printableA.totalQuestions, 2);
  assert.equal(printableA.containsConfidentialAnswerKeys, false);
  assert.ok(!JSON.stringify(printableA).includes(examA.questions[0].explanation));

  const schemeA = await assessmentService.getConfidentialMarkingScheme(principalA, examA.exam.id);
  assert.equal((schemeA.answerKeys || []).length, 2);

  // Adversarial: Student A & Principal B CANNOT access School A's confidential marking scheme
  await assert.rejects(
    () => assessmentService.getConfidentialMarkingScheme(studentAActor, examA.exam.id),
    (err: unknown) => err instanceof SchoolAssessmentError && err.statusCode === 403
  );
  await assert.rejects(
    () => assessmentService.getConfidentialMarkingScheme(principalB, examA.exam.id),
    (err: unknown) => err instanceof SchoolAssessmentError && err.statusCode === 404
  );

  // Step 5: Snapshot-bound CBT delivery for School A & School B (dual approval)
  // Persist immutable snapshots into shared PostgreSQL snapshot table for CBT binding
  cbtState.instanceExamSnapshots.push(
    {
      id: snapA.id,
      tenant_id: TENANT_A,
      school_id: SCHOOL_A,
      application_instance_id: INSTANCE_A,
      exam_configuration_id: snapA.examConfigurationId,
      snapshot_version: snapA.snapshotVersion,
      publication_status: 'published',
      title: snapA.title,
      subject_reference_id: snapA.subjectReferenceId,
      academic_session: snapA.academicSession,
      term: snapA.term,
      duration_minutes: snapA.durationMinutes,
      snapshot_sha256: snapA.snapshotSha256,
      student_questions_json: snapA.studentQuestions,
      answer_keys_json: snapA.answerKeys
    },
    {
      id: snapB.id,
      tenant_id: TENANT_B,
      school_id: SCHOOL_B,
      application_instance_id: INSTANCE_B,
      exam_configuration_id: snapB.examConfigurationId,
      snapshot_version: snapB.snapshotVersion,
      publication_status: 'published',
      title: snapB.title,
      subject_reference_id: snapB.subjectReferenceId,
      academic_session: snapB.academicSession,
      term: snapB.term,
      duration_minutes: snapB.durationMinutes,
      snapshot_sha256: snapB.snapshotSha256,
      student_questions_json: snapB.studentQuestions,
      answer_keys_json: snapB.answerKeys
    }
  );

  const cbtExamA = await cbtService.createExamFromPublishedSnapshot(cbtTeacherA, {
    applicationInstanceId: INSTANCE_A,
    schoolId: SCHOOL_A,
    examSnapshotId: snapA.id,
    passMark: 50,
    scheduledStartAt: new Date(Date.now() - 60_000).toISOString(),
    scheduledEndAt: new Date(Date.now() + 3600_000).toISOString(),
    eligibleStudentIds: [STUDENT_A1, STUDENT_A2],
    requiresDualApproval: true
  });
  await cbtService.approveAndReleaseExam(cbtTeacherA, { applicationInstanceId: INSTANCE_A, examId: cbtExamA.id, decision: 'approved' });
  await cbtService.approveAndReleaseExam(cbtPrincipalA, { applicationInstanceId: INSTANCE_A, examId: cbtExamA.id, decision: 'approved' });

  const cbtExamB = await cbtService.createExamFromPublishedSnapshot(cbtTeacherB, {
    applicationInstanceId: INSTANCE_B,
    schoolId: SCHOOL_B,
    examSnapshotId: snapB.id,
    passMark: 50,
    scheduledStartAt: new Date(Date.now() - 60_000).toISOString(),
    scheduledEndAt: new Date(Date.now() + 3600_000).toISOString(),
    eligibleStudentIds: [STUDENT_B1],
    requiresDualApproval: true
  });
  await cbtService.approveAndReleaseExam(cbtTeacherB, { applicationInstanceId: INSTANCE_B, examId: cbtExamB.id, decision: 'approved' });
  await cbtService.approveAndReleaseExam(cbtPrincipalB, { applicationInstanceId: INSTANCE_B, examId: cbtExamB.id, decision: 'approved' });

  // Step 6: School A Student A1 & School B Student B1 take their respective CBT exams
  const sessA1 = await cbtService.startOrResumeCandidateSession(cbtStudentA1, {
    applicationInstanceId: INSTANCE_A,
    examId: cbtExamA.id,
    studentId: STUDENT_A1,
    deviceFingerprint: 'kiosk-school-a-1'
  });
  assert.equal(cbtExamA.examSnapshotId, snapA.id);
  await cbtService.autosaveAnswer(cbtStudentA1, {
    applicationInstanceId: INSTANCE_A,
    sessionId: sessA1.sessionId,
    sessionToken: sessA1.sessionToken,
    questionId: examA.questions[0].id,
    selectedOption: 'B',
    clientSequence: 1
  });
  await cbtService.autosaveAnswer(cbtStudentA1, {
    applicationInstanceId: INSTANCE_A,
    sessionId: sessA1.sessionId,
    sessionToken: sessA1.sessionToken,
    questionId: examA.questions[1].id,
    writtenResponse: 'Total linear momentum is conserved in an isolated system: m1u1 + m2u2 = m1v1 + m2v2.',
    clientSequence: 2
  });
  const subA1 = await cbtService.submitSession(cbtStudentA1, {
    applicationInstanceId: INSTANCE_A,
    sessionId: sessA1.sessionId,
    sessionToken: sessA1.sessionToken,
    idempotencyKey: 'sub-a1-final'
  });
  assert.equal(subA1.objectiveScore, 5);

  const sessB1 = await cbtService.startOrResumeCandidateSession(cbtStudentB1, {
    applicationInstanceId: INSTANCE_B,
    examId: cbtExamB.id,
    studentId: STUDENT_B1,
    deviceFingerprint: 'kiosk-school-b-1'
  });
  await cbtService.autosaveAnswer(cbtStudentB1, {
    applicationInstanceId: INSTANCE_B,
    sessionId: sessB1.sessionId,
    sessionToken: sessB1.sessionToken,
    questionId: examB.questions[0].id,
    selectedOption: 'B',
    clientSequence: 1
  });
  const subB1 = await cbtService.submitSession(cbtStudentB1, {
    applicationInstanceId: INSTANCE_B,
    sessionId: sessB1.sessionId,
    sessionToken: sessB1.sessionToken,
    idempotencyKey: 'sub-b1-final'
  });
  assert.equal(subB1.objectiveScore, 10);

  // Step 7: Staged Marking -> Moderation -> SoD Results Approval -> Controlled Publication (School A)
  const markedA1 = await cbtService.markSubmission(cbtTeacherA, {
    applicationInstanceId: INSTANCE_A,
    examId: cbtExamA.id,
    submissionId: subA1.submissionId,
    rubricBreakdown: [
      { questionId: examA.questions[1].id, awardedMarks: 3, maxMarks: 5, examinerComment: 'Clear statement' }
    ],
    examinerNotes: 'Solid momentum answer'
  });
  assert.equal(markedA1.totalScore, 8);
  assert.equal(markedA1.percentage, 80);
  assert.equal(markedA1.gradeLetter, 'A1');
  assert.equal(markedA1.workflowStatus, 'marked');

  // Student A1 CANNOT view unpublished result yet
  await assert.rejects(
    () => cbtService.getStudentPublishedResult(cbtStudentA1, { applicationInstanceId: INSTANCE_A, examId: cbtExamA.id }),
    (err: unknown) => err instanceof CbtLockdownError && err.code === 'NOT_FOUND'
  );

  // Moderator adjusts score by +1 with written justification
  const moderatedA1 = await cbtService.moderateSubmission(cbtModeratorA, {
    applicationInstanceId: INSTANCE_A,
    resultRecordId: markedA1.id,
    moderationAdjustment: 1,
    moderatorNotes: 'Awarded full mark for isolated system equation.'
  });
  assert.equal(moderatedA1.totalScore, 9);
  assert.equal(moderatedA1.workflowStatus, 'moderated');

  // Cannot publish before approval
  await assert.rejects(
    () => cbtService.publishApprovedResults(cbtPrincipalA, { applicationInstanceId: INSTANCE_A, examId: cbtExamA.id }),
    (err: unknown) => err instanceof CbtLockdownError && err.code === 'CONFLICT'
  );

  // Separation of duties: Teacher A (marker) CANNOT approve own marked result!
  await assert.rejects(
    () => cbtService.approveExamResults(cbtTeacherA, { applicationInstanceId: INSTANCE_A, examId: cbtExamA.id }),
    (err: unknown) => err instanceof CbtLockdownError && err.code === 'SEPARATION_OF_DUTIES_VIOLATION' && err.httpStatus === 403
  );

  // Principal A approves & publishes
  const approvedA = await cbtService.approveExamResults(cbtPrincipalA, {
    applicationInstanceId: INSTANCE_A,
    examId: cbtExamA.id,
    approvalNotes: 'Verified by Principal A'
  });
  assert.equal(approvedA.approvedCount, 1);

  const publishedA = await cbtService.publishApprovedResults(cbtPrincipalA, {
    applicationInstanceId: INSTANCE_A,
    examId: cbtExamA.id
  });
  assert.equal(publishedA.published, true);
  assert.equal(publishedA.candidateCount, 1);

  // Step 8: Student A1 retrieves OWN published result (moderatorNotes stripped); Student A2 & School B blocked!
  const ownResultA1 = await cbtService.getStudentPublishedResult(cbtStudentA1, {
    applicationInstanceId: INSTANCE_A,
    examId: cbtExamA.id
  });
  assert.equal(ownResultA1.totalScore, 9);
  assert.equal(ownResultA1.gradeLetter, 'A1');
  assert.equal(ownResultA1.moderatorNotes, null);

  await assert.rejects(
    () =>
      cbtService.getStudentPublishedResult(cbtStudentA2, {
        applicationInstanceId: INSTANCE_A,
        examId: cbtExamA.id,
        studentId: STUDENT_A1
      }),
    (err: unknown) => err instanceof CbtLockdownError && err.code === 'FORBIDDEN' && err.httpStatus === 403
  );

  // Adversarial cross-school isolation: School B Principal cannot list School A results or audit logs
  const crossSchoolResults = await cbtService.listExamResultsForStaff(cbtPrincipalB, INSTANCE_B, cbtExamA.id);
  assert.equal(crossSchoolResults.length, 0);

  // Step 9: Formal Result Appeal & Re-issue with Immutable Score Audit Trail
  const appeal = await cbtService.submitResultAppeal(cbtStudentA1, {
    applicationInstanceId: INSTANCE_A,
    resultRecordId: ownResultA1.id,
    reason: 'Requesting re-verification of diagram credit on Question 2.'
  });
  assert.equal(appeal.status, 'submitted');

  const resolved = await cbtService.resolveResultAppeal(cbtPrincipalA, {
    applicationInstanceId: INSTANCE_A,
    appealId: appeal.id,
    decision: 'upheld_score_changed',
    revisedScore: 10,
    resolutionNotes: 'Diagram credit confirmed upon independent re-mark.'
  });
  assert.equal(resolved.result.totalScore, 10);
  assert.equal(resolved.result.workflowStatus, 'reissued');
  assert.equal(resolved.result.resultVersion, 2);

  // Immutable score audit log contains complete history (initial_mark -> moderation -> approval -> publication -> appeal_resolution)
  const auditLogs = await cbtService.listExamResultAuditLogs(cbtPrincipalA, INSTANCE_A, cbtExamA.id);
  assert.equal(auditLogs.length, 5);
  assert.deepEqual(
    auditLogs.map(l => l.action),
    ['initial_mark', 'moderation_adjustment', 'approval', 'publication', 'appeal_resolution']
  );
});
