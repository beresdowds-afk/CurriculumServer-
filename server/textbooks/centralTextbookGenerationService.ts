import type {
  IndependentTextbookQaReport,
  ResolvedEffectiveTextbookPolicy,
  TextbookGenerationPolicyRecord,
  TextbookPolicyRulesPayload
} from '../../packages/shared-types/src/textbookGovernance';
import type { DatabasePool } from '../db/postgres';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import {
  CurriculumRetrievalAdapter,
  type CurriculumRetrievalPort
} from '../curriculum/centralCurriculumAdapters';
import { CentralCurriculumRepository } from '../curriculum/centralCurriculumRepository';
import type { CurriculumTopicRecord } from '../curriculum/centralCurriculumTypes';
import { CentralTextbookError, CentralTextbookRepository } from './centralTextbookRepository';
import { CentralTextbookCoverageService } from './centralTextbookCoverageService';
import {
  GeminiTextbookOperationalAdapter,
  type GeneratedChapterSectionsPayload,
  type GeneratedOutlinePayload,
  type TextbookAiAdapter
} from './geminiTextbookAdapter';
import { TextbookContentValidationAdapter } from './textbookValidationAdapter';
import {
  buildCurriculumSnapshotChecksum,
  compileDynamicGeminiTextbookInstructions,
  resolveEffectiveTextbookPolicy
} from './textbookPolicyEngine';
import { TextbookQualityAssuranceEngine } from './textbookQualityAssuranceEngine';
import type { TextbookGovernanceRepositoryContract } from './textbookGovernanceRepository';
import type {
  CentralTextbookChapterRecord,
  CentralTextbookDetail,
  CentralTextbookGenerationJob
} from './centralTextbookTypes';

export type { GeneratedChapterSectionsPayload, GeneratedOutlinePayload, TextbookAiAdapter };

function isCurriculumRetrievalPort(candidate: unknown): candidate is CurriculumRetrievalPort {
  return Boolean(
    candidate &&
    typeof candidate === 'object' &&
    typeof (candidate as CurriculumRetrievalPort).getSubjectForApprovedPublishedCurriculum === 'function'
  );
}

/**
 * Curriculum-Grounded & Policy-Governed Central Textbook Generation Service.
 * - Retrieves curriculum strictly via CurriculumRetrievalPort (zero cross-domain curriculum SQL).
 * - Resolves Super Admin policy hierarchy (Global -> Class-Level -> Subject-and-Class) before generation.
 * - Dynamically compiles Gemini system instructions from active policies and fences retrieved NERDC data.
 * - Persists resolved policy contexts, Gemini provenance, glossaries, illustrations, citations, and 7-dimension QA reports.
 * - Never auto-publishes or auto-approves generated textbooks; supports controlled test generations and targeted section remediation.
 */
export class CentralTextbookGenerationService {
  private readonly curriculumPort: CurriculumRetrievalPort;
  private readonly legacyValidator = new TextbookContentValidationAdapter();
  private readonly qaEngine = new TextbookQualityAssuranceEngine();

  constructor(
    private readonly pool: DatabasePool,
    curriculumSource: CurriculumRetrievalPort | CentralCurriculumRepository = new CentralCurriculumRepository(pool),
    private readonly textbookRepo: CentralTextbookRepository = new CentralTextbookRepository(pool),
    private readonly coverageService: CentralTextbookCoverageService = new CentralTextbookCoverageService(
      pool,
      isCurriculumRetrievalPort(curriculumSource)
        ? curriculumSource
        : new CurriculumRetrievalAdapter(curriculumSource)
    ),
    private readonly aiAdapter: TextbookAiAdapter = new GeminiTextbookOperationalAdapter(),
    private readonly governanceRepo?: TextbookGovernanceRepositoryContract
  ) {
    this.curriculumPort = isCurriculumRetrievalPort(curriculumSource)
      ? curriculumSource
      : new CurriculumRetrievalAdapter(curriculumSource);
  }

  private assertEditorialAdmin(actor: VerifiedTenantPrincipal): void {
    if (actor.role !== 'super_admin') {
      throw new CentralTextbookError('FORBIDDEN', 'Only central editorial administrators may initiate textbook generation.');
    }
  }

  private async resolvePolicyForScope(
    actor: VerifiedTenantPrincipal,
    scope: {
      educationLevelId: string;
      educationLevelName: string;
      classGradeId: string;
      classGradeName: string;
      subjectId: string;
      subjectName: string;
      curriculumVersionId: string;
      academicSession?: string;
      candidateSubjectRules?: TextbookPolicyRulesPayload;
    }
  ): Promise<ResolvedEffectiveTextbookPolicy | null> {
    if (!this.governanceRepo) return null;

    const applicable = await this.governanceRepo.findApplicablePoliciesForScope(actor, {
      educationLevelId: scope.educationLevelId,
      classGradeId: scope.classGradeId,
      subjectId: scope.subjectId,
      curriculumVersionId: scope.curriculumVersionId,
      academicSession: scope.academicSession
    });

    let effectiveSubjectPolicy: TextbookGenerationPolicyRecord | null = applicable.subjectClassPolicy;
    if (scope.candidateSubjectRules) {
      const nowIso = new Date().toISOString();
      effectiveSubjectPolicy = {
        id: applicable.subjectClassPolicy?.id || 'candidate-preview-policy',
        scopeLevel: 'subject_class',
        educationLevelId: scope.educationLevelId,
        educationLevelName: scope.educationLevelName,
        classGradeId: scope.classGradeId,
        classGradeName: scope.classGradeName,
        subjectId: scope.subjectId,
        subjectName: scope.subjectName,
        curriculumVersionId: scope.curriculumVersionId,
        academicSession: scope.academicSession || '',
        policyCode: applicable.subjectClassPolicy?.policyCode || 'CANDIDATE-PREVIEW',
        title: applicable.subjectClassPolicy?.title || `Candidate Policy for ${scope.subjectName} (${scope.classGradeName})`,
        enabled: true,
        activeVersionId: 'candidate-preview-version',
        currentVersionNumber: (applicable.subjectClassPolicy?.currentVersionNumber || 0) + 1,
        activeVersion: {
          id: 'candidate-preview-version',
          policyId: applicable.subjectClassPolicy?.id || 'candidate-preview-policy',
          versionNumber: (applicable.subjectClassPolicy?.currentVersionNumber || 0) + 1,
          previousVersionId: applicable.subjectClassPolicy?.activeVersionId || null,
          status: 'draft',
          rules: scope.candidateSubjectRules,
          changedFields: ['candidate_preview'],
          changeReason: 'Controlled Super Admin policy preview / test generation',
          createdBy: actor.email || actor.userId || 'super_admin',
          createdAt: nowIso
        },
        createdBy: actor.email || actor.userId || 'super_admin',
        updatedBy: actor.email || actor.userId || 'super_admin',
        createdAt: nowIso,
        updatedAt: nowIso
      };
    }

    return resolveEffectiveTextbookPolicy({
      educationLevelId: scope.educationLevelId,
      educationLevelName: scope.educationLevelName,
      classGradeId: scope.classGradeId,
      classGradeName: scope.classGradeName,
      subjectId: scope.subjectId,
      subjectName: scope.subjectName,
      curriculumVersionId: scope.curriculumVersionId,
      academicSession: scope.academicSession,
      globalPolicy: applicable.globalPolicy,
      classLevelPolicy: applicable.classLevelPolicy,
      subjectClassPolicy: effectiveSubjectPolicy
    });
  }

  /**
   * Resolves effective policy & dynamically compiles Gemini system instructions for Super Admin preview
   * without invoking Gemini or writing textbook records.
   */
  async previewResolvedPolicyAndInstructions(
    actor: VerifiedTenantPrincipal,
    input: {
      subjectIdOrCode: string;
      classGrade: string;
      curriculumVersionId?: string;
      academicSession?: string;
      stage?: 'outline' | 'chapter_sections' | 'section_correction' | 'test_generation';
      candidateRules?: TextbookPolicyRulesPayload;
    }
  ): Promise<{
    resolvedPolicy: ResolvedEffectiveTextbookPolicy;
    compiledSystemInstruction: string;
    curriculumSummary: {
      subjectId: string;
      subjectName: string;
      classGradeId: string;
      classGradeName: string;
      curriculumVersionId: string;
      topicCount: number;
      objectiveCount: number;
      topics: Array<{ id: string; title: string; term: string; objectiveCount: number }>;
      curriculumSnapshotChecksum: string;
    };
  }> {
    this.assertEditorialAdmin(actor);
    if (!this.governanceRepo) {
      throw new CentralTextbookError('VALIDATION_ERROR', 'Governance repository is not configured.');
    }

    let curriculumPayload;
    try {
      curriculumPayload = await this.curriculumPort.getSubjectForApprovedPublishedCurriculum(
        actor,
        input.subjectIdOrCode,
        { versionId: input.curriculumVersionId, classGrade: input.classGrade }
      );
    } catch (err: unknown) {
      throw new CentralTextbookError('VALIDATION_ERROR', (err instanceof Error ? err.message : String(err)) || 'Approved/published curriculum validation failed.');
    }

    const { subject, grade: gradeRecord, topicsForGrade, competencies } = curriculumPayload;
    if (!topicsForGrade || topicsForGrade.length === 0) {
      throw new CentralTextbookError(
        'VALIDATION_ERROR',
        `No approved NERDC topics exist for ${subject.name} (${gradeRecord.name}). Generation is blocked until curriculum topics are authored.`
      );
    }

    const resolvedPolicy = await this.resolvePolicyForScope(actor, {
      educationLevelId: subject.educationLevelId,
      educationLevelName: subject.educationLevelCode || subject.educationLevelId,
      classGradeId: gradeRecord.id,
      classGradeName: gradeRecord.name,
      subjectId: subject.id,
      subjectName: subject.name,
      curriculumVersionId: subject.curriculumVersionId,
      academicSession: input.academicSession,
      candidateSubjectRules: input.candidateRules
    });

    if (!resolvedPolicy) {
      throw new CentralTextbookError('VALIDATION_ERROR', 'Unable to resolve effective textbook generation policy.');
    }

    const stage = input.stage || 'chapter_sections';
    const compiledSystemInstruction = compileDynamicGeminiTextbookInstructions(resolvedPolicy, stage);
    const curriculumSnapshotChecksum = buildCurriculumSnapshotChecksum({
      subject,
      classGrade: gradeRecord.name,
      topics: topicsForGrade,
      competencies
    });

    return {
      resolvedPolicy,
      compiledSystemInstruction,
      curriculumSummary: {
        subjectId: subject.id,
        subjectName: subject.name,
        classGradeId: gradeRecord.id,
        classGradeName: gradeRecord.name,
        curriculumVersionId: subject.curriculumVersionId,
        topicCount: topicsForGrade.length,
        objectiveCount: topicsForGrade.reduce((acc, t) => acc + (t.objectives?.length || 0), 0),
        topics: topicsForGrade.map(t => ({
          id: t.id,
          title: t.title,
          term: t.term,
          objectiveCount: t.objectives?.length || 0
        })),
        curriculumSnapshotChecksum
      }
    };
  }

  async generateTextbookOutline(
    actor: VerifiedTenantPrincipal,
    input: {
      subjectIdOrCode: string;
      classGrade: string;
      curriculumVersionId?: string;
      authorName?: string;
      publisherName?: string;
      academicYear?: string;
      idempotencyKey?: string;
      maxAttempts?: number;
      isTestGeneration?: boolean;
      candidateRules?: TextbookPolicyRulesPayload;
      topicIdsFilter?: string[];
    }
  ): Promise<{
    textbook: CentralTextbookDetail;
    job: CentralTextbookGenerationJob;
    resolvedPolicy?: ResolvedEffectiveTextbookPolicy | null;
    resolvedContextId?: string | null;
  }> {
    this.assertEditorialAdmin(actor);

    if (input.idempotencyKey?.trim()) {
      const existingJob = await this.textbookRepo.findGenerationJobByIdempotencyKey(actor, input.idempotencyKey.trim());
      if (existingJob && existingJob.status === 'completed' && existingJob.textbookId) {
        const existingBook = await this.textbookRepo.getTextbookById(actor, existingJob.textbookId);
        if (existingBook) {
          return { textbook: existingBook, job: existingJob };
        }
      }
    }

    // Strict Gate 1: Curriculum MUST be both editorially approved AND published.
    let curriculumPayload;
    try {
      curriculumPayload = await this.curriculumPort.getSubjectForApprovedPublishedCurriculum(
        actor,
        input.subjectIdOrCode,
        {
          versionId: input.curriculumVersionId,
          classGrade: input.classGrade
        }
      );
    } catch (err: unknown) {
      throw new CentralTextbookError('VALIDATION_ERROR', (err instanceof Error ? err.message : String(err)) || 'Approved/published curriculum validation failed.');
    }

    const { subject, grade: gradeRecord, competencies } = curriculumPayload;
    let topicsForGrade = curriculumPayload.topicsForGrade;
    if (input.topicIdsFilter && input.topicIdsFilter.length > 0) {
      const wanted = new Set(input.topicIdsFilter);
      topicsForGrade = topicsForGrade.filter(t => wanted.has(t.id));
    }
    if (!topicsForGrade || topicsForGrade.length === 0) {
      throw new CentralTextbookError(
        'VALIDATION_ERROR',
        `Cannot generate textbook: zero approved NERDC topics matched for ${subject.name} (${gradeRecord.name}).`
      );
    }

    // Strict Gate 2: Resolve Super Admin Policy Hierarchy (Global -> Class -> Subject-Class)
    const resolvedPolicy = await this.resolvePolicyForScope(actor, {
      educationLevelId: subject.educationLevelId,
      educationLevelName: subject.educationLevelCode || subject.educationLevelId,
      classGradeId: gradeRecord.id,
      classGradeName: gradeRecord.name,
      subjectId: subject.id,
      subjectName: subject.name,
      curriculumVersionId: subject.curriculumVersionId,
      academicSession: input.academicYear,
      candidateSubjectRules: input.candidateRules
    });

    const compiledSystemInstruction = resolvedPolicy
      ? compileDynamicGeminiTextbookInstructions(
          resolvedPolicy,
          input.isTestGeneration ? 'test_generation' : 'outline'
        )
      : undefined;

    const curriculumSnapshotChecksum = buildCurriculumSnapshotChecksum({
      subject,
      classGrade: gradeRecord.name,
      topics: topicsForGrade,
      competencies
    });

    const execMeta = this.aiAdapter.getExecutionMetadata?.() ?? {
      model: 'gemini-4-hydrogen',
      promptVersion: 'v2.nerdc-grounded',
      generationConfig: {}
    };

    const persistedPolicyVersionIds = resolvedPolicy
      ? resolvedPolicy.policyVersionIds.filter(id => id !== 'candidate-preview-version')
      : [];

    let job = await this.textbookRepo.createGenerationJob(actor, {
      curriculumVersionId: subject.curriculumVersionId,
      subjectId: subject.id,
      classGradeName: gradeRecord.name,
      jobType: 'outline',
      maxAttempts: input.maxAttempts ?? 3,
      idempotencyKey: input.idempotencyKey || null,
      geminiModel: execMeta.model,
      promptVersion: execMeta.promptVersion,
      generationConfig: {
        ...execMeta.generationConfig,
        ...(resolvedPolicy ? { policyResolutionChecksum: resolvedPolicy.resolutionChecksum } : {})
      },
      isTestGeneration: Boolean(input.isTestGeneration),
      policyVersionIds: persistedPolicyVersionIds,
      payload: {
        subjectIdOrCode: input.subjectIdOrCode,
        classGrade: gradeRecord.name,
        authorName: input.authorName || null,
        academicYear: input.academicYear || '',
        isTestGeneration: Boolean(input.isTestGeneration)
      }
    });

    const maxAttempts = job.maxAttempts;
    let lastErr: Error | undefined;
    let outline: GeneratedOutlinePayload | undefined;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      job = await this.textbookRepo.updateGenerationJob(actor, job.id, {
        status: 'running',
        attemptCount: attempt,
        progressPercent: 25,
        currentStep: `Generating policy-governed outline (attempt ${attempt}/${maxAttempts})`,
        lastError: null,
        checkpointData: {
          curriculumValidatedAt: new Date().toISOString(),
          curriculumVersionId: subject.curriculumVersionId,
          curriculumSnapshotChecksum,
          topicCount: topicsForGrade.length,
          geminiModel: execMeta.model,
          policyResolutionChecksum: resolvedPolicy?.resolutionChecksum || null
        }
      });

      try {
        const candidate = await this.aiAdapter.generateOutline({
          actor,
          subject,
          classGrade: gradeRecord.name,
          topics: topicsForGrade,
          competencies,
          resolvedPolicy: resolvedPolicy || undefined,
          compiledSystemInstruction
        });
        if (!candidate || !Array.isArray(candidate.chapters) || candidate.chapters.length === 0) {
          throw new Error('Generated outline contained zero chapters.');
        }
        outline = candidate;
        break;
      } catch (err: unknown) {
        lastErr = err instanceof Error ? err : new Error(String(err));
        await this.textbookRepo.updateGenerationJob(actor, job.id, {
          status: attempt < maxAttempts ? 'paused_for_recovery' : 'failed',
          lastError: lastErr.message,
          currentStep: attempt < maxAttempts
            ? `Attempt ${attempt} failed; preparing retry`
            : `Generation failed after ${attempt} attempts`,
          completed: attempt >= maxAttempts
        });
      }
    }

    if (!outline) {
      throw new CentralTextbookError(
        'VALIDATION_ERROR',
        `Textbook outline generation failed: ${lastErr?.message || 'Unknown error'}`
      );
    }

    const prefix = input.isTestGeneration ? 'tb-test' : 'tb';
    const textbookId = `${prefix}-${subject.code.toLowerCase().replace(/[^a-z0-9]+/g, '')}-${gradeRecord.code.toLowerCase()}-${Date.now()}`;
    const validTopicIds = new Set(topicsForGrade.map(t => t.id));
    const defaultTopicIds = topicsForGrade.map(t => t.id);
    const defaultObjectiveIds = topicsForGrade.flatMap(t => t.objectives.map(o => o.id));

    const chapters = outline.chapters.map((ch, idx) => {
      const groundedTopicIds = (ch.topicIds || []).filter(id => validTopicIds.has(id));
      const resolvedTopicIds = groundedTopicIds.length > 0
        ? groundedTopicIds
        : [defaultTopicIds[idx % defaultTopicIds.length]];
      return {
        id: `${textbookId}-ch-${ch.chapterNumber || idx + 1}`,
        chapterNumber: ch.chapterNumber || idx + 1,
        title: (ch.title || `Chapter ${idx + 1}`).trim(),
        summary: (ch.summary || '').trim(),
        introductoryExplanation: (ch.introductoryExplanation || ch.summary || '').trim(),
        topicIds: resolvedTopicIds,
        learningObjectiveIds: ch.learningObjectiveIds?.length
          ? ch.learningObjectiveIds
          : defaultObjectiveIds.slice(idx, idx + 2),
        learningObjectives: ch.learningObjectives || []
      };
    });

    // Strictly persisted as 'draft' with 'pending' editorial approval — NEVER 'published'.
    const textbook = await this.textbookRepo.createTextbookDraft(actor, {
      id: textbookId,
      frameworkId: subject.frameworkId,
      curriculumVersionId: subject.curriculumVersionId,
      educationLevelId: subject.educationLevelId,
      subjectId: subject.id,
      classGradeId: gradeRecord.id,
      classGradeName: gradeRecord.name,
      subjectName: subject.name,
      title: (outline.title || `${subject.name} for ${gradeRecord.name}`).trim(),
      description: (outline.description || `Curriculum-aligned draft textbook for ${subject.name} (${gradeRecord.name}).`).trim(),
      academicYear: outline.academicYear || input.academicYear || '',
      publisher: {
        id: 'pub-central-editorial',
        name: input.publisherName || 'Curriculum Server Central Press'
      },
      author: {
        id: 'auth-central-ai-team',
        fullName: input.authorName || 'Curriculum Server Academic AI & Editorial Board',
        affiliation: 'Central Textbook Directorate'
      },
      provenanceKind: 'ai_generated',
      geminiModel: execMeta.model,
      promptVersion: execMeta.promptVersion,
      generationConfig: {
        ...execMeta.generationConfig,
        ...(resolvedPolicy ? { policyResolutionChecksum: resolvedPolicy.resolutionChecksum } : {})
      },
      isTestGeneration: Boolean(input.isTestGeneration),
      policyVersionIds: persistedPolicyVersionIds,
      chapters
    });

    let resolvedContextId: string | null = null;
    if (this.governanceRepo && resolvedPolicy && compiledSystemInstruction) {
      const ctx = await this.governanceRepo.saveResolvedGenerationContext(actor, {
        generationJobId: job.id,
        textbookId,
        resolvedPolicy: {
          ...resolvedPolicy,
          sourcePolicies: {
            ...resolvedPolicy.sourcePolicies,
            subjectClass:
              resolvedPolicy.sourcePolicies.subjectClass?.versionId === 'candidate-preview-version'
                ? null
                : resolvedPolicy.sourcePolicies.subjectClass
          }
        },
        compiledSystemInstruction,
        curriculumSnapshotChecksum,
        isTestGeneration: Boolean(input.isTestGeneration)
      });
      resolvedContextId = ctx.id;
    }

    await this.coverageService.recomputeAndPersistCoverage(actor, textbookId);
    const completedBook = await this.textbookRepo.getTextbookById(actor, textbookId);
    job = await this.textbookRepo.updateGenerationJob(actor, job.id, {
      textbookId,
      status: 'completed',
      progressPercent: 100,
      currentStep: input.isTestGeneration
        ? 'Controlled test outline persisted awaiting sample chapter generation and QA evaluation.'
        : 'Draft outline persisted awaiting section generation and editorial review.',
      checkpointData: {
        textbookId,
        chapterCount: chapters.length,
        publicationStatus: 'draft',
        resolvedContextId
      },
      completed: true
    });

    return { textbook: completedBook || textbook, job, resolvedPolicy, resolvedContextId };
  }

  async generateChapterContent(
    actor: VerifiedTenantPrincipal,
    input: {
      textbookId: string;
      chapterId: string;
      idempotencyKey?: string;
      maxAttempts?: number;
      remediationGuidance?: string;
      candidateRules?: TextbookPolicyRulesPayload;
    }
  ): Promise<{
    chapter: CentralTextbookChapterRecord;
    job: CentralTextbookGenerationJob;
    qaReport?: IndependentTextbookQaReport;
  }> {
    this.assertEditorialAdmin(actor);

    const textbook = await this.textbookRepo.getTextbookById(actor, input.textbookId);
    if (!textbook) {
      throw new CentralTextbookError('NOT_FOUND', `Textbook ${input.textbookId} not found.`);
    }
    const chapter = textbook.chapters.find(c => c.id === input.chapterId);
    if (!chapter) {
      throw new CentralTextbookError('NOT_FOUND', `Chapter ${input.chapterId} not found on textbook ${input.textbookId}.`);
    }

    if (input.idempotencyKey?.trim()) {
      const existingJob = await this.textbookRepo.findGenerationJobByIdempotencyKey(actor, input.idempotencyKey.trim());
      if (existingJob && existingJob.status === 'completed') {
        const refreshed = await this.textbookRepo.getTextbookById(actor, input.textbookId);
        const existingChapter = refreshed?.chapters.find(c => c.id === input.chapterId);
        if (existingChapter && existingChapter.sections.length > 0) {
          return { chapter: existingChapter, job: existingJob };
        }
      }
    }

    let chapterTopics: CurriculumTopicRecord[] = [];
    let allGradeTopics: CurriculumTopicRecord[] = [];
    try {
      const curriculumData = await this.curriculumPort.getSubjectForApprovedPublishedCurriculum(
        actor,
        textbook.subjectId,
        { versionId: textbook.curriculumVersionId, classGrade: textbook.classGradeName }
      );
      allGradeTopics = curriculumData.topicsForGrade;
      chapterTopics = allGradeTopics.filter(
        t => chapter.topicIds.includes(t.id) || chapter.topicIds.length === 0
      );
    } catch {
      chapterTopics = [];
      allGradeTopics = [];
    }

    const resolvedPolicy = await this.resolvePolicyForScope(actor, {
      educationLevelId: textbook.educationLevelId,
      educationLevelName: textbook.educationLevelId,
      classGradeId: textbook.classGradeId,
      classGradeName: textbook.classGradeName,
      subjectId: textbook.subjectId,
      subjectName: textbook.subjectName,
      curriculumVersionId: textbook.curriculumVersionId,
      academicSession: textbook.academicYear,
      candidateSubjectRules: input.candidateRules
    });

    const compiledSystemInstruction = resolvedPolicy
      ? compileDynamicGeminiTextbookInstructions(
          resolvedPolicy,
          input.remediationGuidance ? 'section_correction' : 'chapter_sections'
        )
      : undefined;

    const execMeta = this.aiAdapter.getExecutionMetadata?.() ?? {
      model: 'gemini-4-hydrogen',
      promptVersion: 'v2.nerdc-grounded',
      generationConfig: {}
    };

    const persistedPolicyVersionIds = resolvedPolicy
      ? resolvedPolicy.policyVersionIds.filter(id => id !== 'candidate-preview-version')
      : [];

    let job = await this.textbookRepo.createGenerationJob(actor, {
      textbookId: textbook.id,
      curriculumVersionId: textbook.curriculumVersionId,
      subjectId: textbook.subjectId,
      classGradeName: textbook.classGradeName,
      jobType: 'chapter_content',
      maxAttempts: input.maxAttempts ?? 3,
      idempotencyKey: input.idempotencyKey || null,
      geminiModel: execMeta.model,
      promptVersion: execMeta.promptVersion,
      generationConfig: execMeta.generationConfig,
      isTestGeneration: Boolean(textbook.isTestGeneration),
      policyVersionIds: persistedPolicyVersionIds,
      payload: {
        chapterId: chapter.id,
        chapterNumber: chapter.chapterNumber,
        remediationGuidance: input.remediationGuidance || null
      }
    });

    let generated: GeneratedChapterSectionsPayload | undefined;
    let lastErr: Error | undefined;
    for (let attempt = 1; attempt <= job.maxAttempts; attempt += 1) {
      job = await this.textbookRepo.updateGenerationJob(actor, job.id, {
        status: 'running',
        attemptCount: attempt,
        progressPercent: 40,
        currentStep: `Generating governed sections for Chapter ${chapter.chapterNumber} (attempt ${attempt}/${job.maxAttempts})`,
        lastError: null
      });
      try {
        const res = await this.aiAdapter.generateChapterSections({
          actor,
          textbook,
          chapter,
          topics: chapterTopics,
          resolvedPolicy: resolvedPolicy || undefined,
          compiledSystemInstruction,
          remediationGuidance: input.remediationGuidance
        });
        if (!res || !Array.isArray(res.sections) || res.sections.length === 0) {
          throw new Error('Generated chapter response contained zero sections.');
        }
        generated = res;
        break;
      } catch (err: unknown) {
        lastErr = err instanceof Error ? err : new Error(String(err));
        await this.textbookRepo.updateGenerationJob(actor, job.id, {
          status: attempt < job.maxAttempts ? 'paused_for_recovery' : 'failed',
          lastError: lastErr.message,
          currentStep: attempt < job.maxAttempts ? 'Retrying section generation' : 'Chapter generation failed',
          completed: attempt >= job.maxAttempts
        });
      }
    }

    if (!generated) {
      throw new CentralTextbookError(
        'VALIDATION_ERROR',
        `Chapter content generation failed: ${lastErr?.message || 'Unknown error'}`
      );
    }

    const updatedChapter = await this.textbookRepo.saveChapterSections(
      actor,
      textbook.id,
      chapter.id,
      generated.sections.map((sec, idx) => ({
        id: `${chapter.id}-sec-${sec.sectionNumber || idx + 1}`,
        sectionNumber: sec.sectionNumber || idx + 1,
        title: (sec.title || `Section ${idx + 1}`).trim(),
        contentMarkdown: sec.contentMarkdown || '',
        examples: sec.examples || [],
        workedSolutions: sec.workedSolutions || [],
        practicalActivities: sec.practicalActivities || [],
        instructionalTables: sec.instructionalTables || [],
        illustrationSpecs: sec.illustrationSpecs || [],
        keyVocabulary: sec.keyVocabulary || [],
        commonMisconceptions: sec.commonMisconceptions || [],
        objectiveMappings: chapter.learningObjectiveIds.map(objId => ({
          topicId: chapter.topicIds[0] || null,
          learningObjectiveId: objId,
          mappingStrength: 'primary'
        }))
      })),
      {
        chapterSummary: generated.chapterSummary,
        revisionExercises: generated.revisionExercises,
        citations: generated.citations,
        classGradeName: textbook.classGradeName,
        geminiModel: execMeta.model,
        promptVersion: execMeta.promptVersion
      }
    );

    await this.coverageService.recomputeAndPersistCoverage(actor, textbook.id);
    const refreshedBook = await this.textbookRepo.getTextbookById(actor, textbook.id);
    let qaReport: IndependentTextbookQaReport | undefined;

    if (refreshedBook) {
      if (this.governanceRepo) {
        const illustrations = await this.governanceRepo.getIllustrationsForTextbook(actor, textbook.id);
        const evaluated = this.qaEngine.evaluate({
          textbook: refreshedBook,
          requiredTopics: chapterTopics.length > 0 ? chapterTopics : allGradeTopics,
          resolvedPolicy,
          governedIllustrations: illustrations,
          validatedBy: actor.email || actor.userId || 'independent_textbook_qa_engine'
        });
        qaReport = await this.governanceRepo.saveIndependentQaReport(actor, evaluated);
      } else {
        const validation = this.legacyValidator.validate(refreshedBook, chapterTopics);
        await this.textbookRepo.saveValidationReport(actor, {
          textbookId: textbook.id,
          curriculumVersionId: textbook.curriculumVersionId,
          overallPassed: validation.overallPassed,
          readinessScore: validation.readinessScore,
          findings: validation.findings,
          summary: validation.summary
        });
      }
    }

    job = await this.textbookRepo.updateGenerationJob(actor, job.id, {
      status: 'completed',
      progressPercent: 100,
      currentStep: qaReport
        ? `Chapter ${chapter.chapterNumber} saved; Independent QA: ${qaReport.weightedScore}/100 (${qaReport.qaDecision}).`
        : `Chapter ${chapter.chapterNumber} sections validated and saved for editorial review.`,
      checkpointData: {
        chapterId: chapter.id,
        sectionsCount: updatedChapter.sections.length,
        qaDecision: qaReport?.qaDecision || null,
        qaScore: qaReport?.weightedScore ?? null
      },
      completed: true
    });

    return { chapter: updatedChapter, job, qaReport };
  }

  /**
   * Targeted section/chapter remediation without regenerating the entire textbook.
   */
  async regenerateChapterWithRemediation(
    actor: VerifiedTenantPrincipal,
    input: {
      textbookId: string;
      chapterId: string;
      remediationGuidance: string;
    }
  ): Promise<{
    chapter: CentralTextbookChapterRecord;
    job: CentralTextbookGenerationJob;
    qaReport?: IndependentTextbookQaReport;
  }> {
    this.assertEditorialAdmin(actor);
    if (!input.remediationGuidance?.trim()) {
      throw new CentralTextbookError('VALIDATION_ERROR', 'remediationGuidance is required for targeted regeneration.');
    }
    return this.generateChapterContent(actor, {
      textbookId: input.textbookId,
      chapterId: input.chapterId,
      remediationGuidance: input.remediationGuidance.trim()
    });
  }

  /**
   * Super Admin Controlled Test Generation:
   * Generates a sample outline + first chapter against real NERDC topics using either active or candidate policy rules,
   * evaluates it with the independent 7-dimension QA engine, and marks it isTestGeneration=true so it can NEVER be published.
   */
  async runControlledTestGeneration(
    actor: VerifiedTenantPrincipal,
    input: {
      subjectIdOrCode: string;
      classGrade: string;
      curriculumVersionId?: string;
      academicSession?: string;
      topicIdsFilter?: string[];
      candidateRules?: TextbookPolicyRulesPayload;
    }
  ): Promise<{
    textbook: CentralTextbookDetail;
    resolvedPolicy: ResolvedEffectiveTextbookPolicy;
    compiledSystemInstruction: string;
    qaReport: IndependentTextbookQaReport;
    jobs: CentralTextbookGenerationJob[];
  }> {
    this.assertEditorialAdmin(actor);
    const outlineResult = await this.generateTextbookOutline(actor, {
      subjectIdOrCode: input.subjectIdOrCode,
      classGrade: input.classGrade,
      curriculumVersionId: input.curriculumVersionId,
      academicYear: input.academicSession,
      isTestGeneration: true,
      candidateRules: input.candidateRules,
      topicIdsFilter: input.topicIdsFilter
    });

    const jobs: CentralTextbookGenerationJob[] = [outlineResult.job];
    const firstChapter = outlineResult.textbook.chapters[0];
    let qaReport: IndependentTextbookQaReport | undefined;

    if (firstChapter) {
      const chResult = await this.generateChapterContent(actor, {
        textbookId: outlineResult.textbook.id,
        chapterId: firstChapter.id,
        candidateRules: input.candidateRules
      });
      jobs.push(chResult.job);
      qaReport = chResult.qaReport;
    }

    const finalBook = (await this.textbookRepo.getTextbookById(actor, outlineResult.textbook.id)) || outlineResult.textbook;
    const resolvedPolicy = outlineResult.resolvedPolicy!;
    const compiledSystemInstruction = compileDynamicGeminiTextbookInstructions(resolvedPolicy, 'test_generation');

    if (!qaReport) {
      qaReport = this.qaEngine.evaluate({
        textbook: finalBook,
        requiredTopics: [],
        resolvedPolicy,
        validatedBy: actor.email || actor.userId || 'independent_textbook_qa_engine'
      });
    }

    if (this.governanceRepo) {
      await this.governanceRepo.recordGovernanceAuditLog(actor, {
        eventType: 'controlled_test_generation_completed',
        entityType: 'central_textbook',
        entityId: finalBook.id,
        summary: `Controlled test generation for ${finalBook.subjectName} (${finalBook.classGradeName}): QA ${qaReport.weightedScore}/100 (${qaReport.qaDecision})`,
        payload: {
          resolutionChecksum: resolvedPolicy.resolutionChecksum,
          qaDecision: qaReport.qaDecision,
          weightedScore: qaReport.weightedScore,
          usedCandidateRules: Boolean(input.candidateRules)
        }
      });
    }

    return {
      textbook: finalBook,
      resolvedPolicy,
      compiledSystemInstruction,
      qaReport,
      jobs
    };
  }

  async generateFullTextbook(
    actor: VerifiedTenantPrincipal,
    input: {
      subjectIdOrCode: string;
      classGrade: string;
      curriculumVersionId?: string;
      authorName?: string;
      publisherName?: string;
      academicYear?: string;
      idempotencyKey?: string;
    }
  ): Promise<{ textbook: CentralTextbookDetail; jobs: CentralTextbookGenerationJob[] }> {
    const { textbook, job: outlineJob } = await this.generateTextbookOutline(actor, input);
    const jobs: CentralTextbookGenerationJob[] = [outlineJob];
    for (const ch of textbook.chapters) {
      const { job: chJob } = await this.generateChapterContent(actor, {
        textbookId: textbook.id,
        chapterId: ch.id,
        idempotencyKey: input.idempotencyKey ? `${input.idempotencyKey}:ch-${ch.chapterNumber}` : undefined
      });
      jobs.push(chJob);
    }
    const finalBook = await this.textbookRepo.getTextbookById(actor, textbook.id);
    return { textbook: finalBook || textbook, jobs };
  }

  async retryJob(
    actor: VerifiedTenantPrincipal,
    jobId: string
  ): Promise<CentralTextbookGenerationJob | { job: CentralTextbookGenerationJob; result: unknown }> {
    this.assertEditorialAdmin(actor);
    const existing = await this.textbookRepo.getGenerationJob(actor, jobId);
    if (!existing) {
      throw new CentralTextbookError('NOT_FOUND', `Generation job ${jobId} not found.`);
    }
    if (existing.status === 'completed') {
      return existing;
    }

    if (existing.jobType === 'outline') {
      const result = await this.generateTextbookOutline(actor, {
        subjectIdOrCode: String(existing.payload.subjectIdOrCode || existing.subjectId),
        classGrade: String(existing.payload.classGrade || existing.classGradeName),
        curriculumVersionId: existing.curriculumVersionId,
        authorName: typeof existing.payload.authorName === 'string' ? existing.payload.authorName : undefined,
        isTestGeneration: Boolean(existing.isTestGeneration || existing.payload.isTestGeneration),
        maxAttempts: existing.maxAttempts
      });
      return { job: result.job, result: result.textbook };
    }

    if (existing.jobType === 'chapter_content' && existing.textbookId && existing.payload.chapterId) {
      const result = await this.generateChapterContent(actor, {
        textbookId: existing.textbookId,
        chapterId: String(existing.payload.chapterId),
        remediationGuidance:
          typeof existing.payload.remediationGuidance === 'string'
            ? existing.payload.remediationGuidance
            : undefined,
        maxAttempts: existing.maxAttempts
      });
      return { job: result.job, result: result.chapter };
    }

    throw new CentralTextbookError('VALIDATION_ERROR', `Job ${jobId} cannot be automatically retried.`);
  }

  async recoverInterruptedJobs(actor: VerifiedTenantPrincipal): Promise<CentralTextbookGenerationJob[]> {
    this.assertEditorialAdmin(actor);
    return this.textbookRepo.markInterruptedJobsForRecovery(actor);
  }
}
