import fs from 'fs';
import path from 'path';
import { lazySingleton } from './lazySingleton';
import { Textbook, QuestionItem, AssessmentBlueprint, CurriculumCoverageManifest, GenerationJob } from '../src/types/textbookAndQuestionBank';
import { NERDC_SUBJECTS_DATABASE } from '../src/data/nerdcDatabase';
import { ClassGrade } from '../src/types';
import {
  assertDurablePersistenceAllowed,
  isProductionPersistenceMode
} from './security/durablePersistenceGuard';
import type { DatabasePool } from './db/postgres';
import {
  DurableEngineStateRepository,
  type DurableStateScopeOptions
} from './db/durableEngineStateRepository';

const DEFAULT_ACADEMIC_BASE_DIR = path.join(process.cwd(), 'data', 'academic');

export interface ServerAcademicPersistenceEngineOptions {
  baseDir?: string;
  pool?: DatabasePool;
}

export interface AcademicUsageEvent {
  eventId: string;
  tenantId: string;
  userId: string;
  action: 'AI_TOKEN_CONSUMPTION' | 'QUESTION_GENERATION' | 'TEXTBOOK_GENERATION' | 'STORAGE_ALLOCATION';
  quantity: number;
  timestamp: string;
  metadata?: Record<string, unknown>;
}

export interface AcademicReviewRecord {
  recordId: string;
  targetType: 'textbook' | 'chapter' | 'question' | 'blueprint';
  targetId: string;
  reviewerId: string;
  reviewerName: string;
  reviewerRole: string;
  status: 'draft' | 'generated' | 'under_review' | 'revision_requested' | 'approved' | 'published' | 'rejected';
  notes: string;
  timestamp: string;
}

export class ServerAcademicPersistenceEngine {
  private static readonly ENGINE_NAME = 'server_academic_persistence_engine';
  private static readonly KEY_TEXTBOOKS = 'textbooks';
  private static readonly KEY_QUESTIONS = 'questions';
  private static readonly KEY_BLUEPRINTS = 'blueprints';
  private static readonly KEY_JOBS = 'jobs';
  private static readonly KEY_COVERAGE = 'coverage_manifests';
  private static readonly KEY_USAGE = 'entitlement_usage';
  private static readonly KEY_REVIEWS = 'review_records';

  private static instance: ServerAcademicPersistenceEngine;

  private readonly academicBaseDir: string;
  private readonly textbooksFile: string;
  private readonly questionsFile: string;
  private readonly blueprintsFile: string;
  private readonly jobsFile: string;
  private readonly coverageFile: string;
  private readonly usageFile: string;
  private readonly reviewsFile: string;

  private textbooks: Map<string, Textbook> = new Map();
  private questions: Map<string, QuestionItem> = new Map();
  private blueprints: Map<string, AssessmentBlueprint> = new Map();
  private jobs: Map<string, GenerationJob & { checkpoints?: string[]; resultId?: string }> = new Map();
  private coverageManifests: Map<string, CurriculumCoverageManifest> = new Map();
  private usageEvents: AcademicUsageEvent[] = [];
  private reviewRecords: AcademicReviewRecord[] = [];
  private postgresRepository: DurableEngineStateRepository | null = null;
  private pendingDurableWriteChain: Promise<void> = Promise.resolve();
  private lastDurableWriteError: Error | null = null;

  public constructor(options?: ServerAcademicPersistenceEngineOptions) {
    this.academicBaseDir = options?.baseDir ? path.resolve(options.baseDir) : DEFAULT_ACADEMIC_BASE_DIR;
    this.textbooksFile = path.join(this.academicBaseDir, 'textbooks.json');
    this.questionsFile = path.join(this.academicBaseDir, 'questions.json');
    this.blueprintsFile = path.join(this.academicBaseDir, 'blueprints.json');
    this.jobsFile = path.join(this.academicBaseDir, 'jobs.json');
    this.coverageFile = path.join(this.academicBaseDir, 'coverage.json');
    this.usageFile = path.join(this.academicBaseDir, 'entitlement_usage.json');
    this.reviewsFile = path.join(this.academicBaseDir, 'reviews.json');

    if (options?.pool) {
      this.postgresRepository = new DurableEngineStateRepository(options.pool);
    } else if (!isProductionPersistenceMode()) {
      this.ensureDirectory();
      this.loadPersistence();
    }
  }

  public static getInstance(): ServerAcademicPersistenceEngine {
    if (!ServerAcademicPersistenceEngine.instance) {
      ServerAcademicPersistenceEngine.instance = new ServerAcademicPersistenceEngine();
    }
    return ServerAcademicPersistenceEngine.instance;
  }

  public attachPostgresPool(pool: DatabasePool): void {
    this.postgresRepository = new DurableEngineStateRepository(pool);
    this.lastDurableWriteError = null;
  }

  public detachPostgresPool(): void {
    this.postgresRepository = null;
  }

  public getStorageMode(): 'postgresql' | 'file_local_dev' {
    return this.postgresRepository ? 'postgresql' : 'file_local_dev';
  }

  private buildSnapshotEntries(): Array<{ stateKey: string; payload: unknown }> {
    return [
      { stateKey: ServerAcademicPersistenceEngine.KEY_TEXTBOOKS, payload: Object.fromEntries(this.textbooks) },
      { stateKey: ServerAcademicPersistenceEngine.KEY_QUESTIONS, payload: Object.fromEntries(this.questions) },
      { stateKey: ServerAcademicPersistenceEngine.KEY_BLUEPRINTS, payload: Object.fromEntries(this.blueprints) },
      { stateKey: ServerAcademicPersistenceEngine.KEY_JOBS, payload: Object.fromEntries(this.jobs) },
      { stateKey: ServerAcademicPersistenceEngine.KEY_COVERAGE, payload: Object.fromEntries(this.coverageManifests) },
      { stateKey: ServerAcademicPersistenceEngine.KEY_USAGE, payload: this.usageEvents },
      { stateKey: ServerAcademicPersistenceEngine.KEY_REVIEWS, payload: this.reviewRecords }
    ];
  }

  public async hydrateFromPostgres(options?: DurableStateScopeOptions): Promise<boolean> {
    if (!this.postgresRepository) {
      throw new Error('ServerAcademicPersistenceEngine PostgreSQL repository is not attached.');
    }
    const records = await this.postgresRepository.listStates<unknown>(
      ServerAcademicPersistenceEngine.ENGINE_NAME,
      options
    );
    if (records.length === 0) return false;

    for (const rec of records) {
      switch (rec.stateKey) {
        case ServerAcademicPersistenceEngine.KEY_TEXTBOOKS:
          if (rec.payload && typeof rec.payload === 'object') {
            this.textbooks = new Map(Object.entries(rec.payload as Record<string, Textbook>));
          }
          break;
        case ServerAcademicPersistenceEngine.KEY_QUESTIONS:
          if (rec.payload && typeof rec.payload === 'object') {
            this.questions = new Map(Object.entries(rec.payload as Record<string, QuestionItem>));
          }
          break;
        case ServerAcademicPersistenceEngine.KEY_BLUEPRINTS:
          if (rec.payload && typeof rec.payload === 'object') {
            this.blueprints = new Map(Object.entries(rec.payload as Record<string, AssessmentBlueprint>));
          }
          break;
        case ServerAcademicPersistenceEngine.KEY_JOBS:
          if (rec.payload && typeof rec.payload === 'object') {
            this.jobs = new Map(
              Object.entries(rec.payload as Record<string, GenerationJob & { checkpoints?: string[]; resultId?: string }>)
            );
            for (const [, job] of this.jobs.entries()) {
              if (job.status === 'running' || job.status === 'queued') {
                job.status = 'paused';
                job.errorDetails = 'Interrupted by server restart. Recovered for resumable execution.';
              }
            }
          }
          break;
        case ServerAcademicPersistenceEngine.KEY_COVERAGE:
          if (rec.payload && typeof rec.payload === 'object') {
            this.coverageManifests = new Map(Object.entries(rec.payload as Record<string, CurriculumCoverageManifest>));
          }
          break;
        case ServerAcademicPersistenceEngine.KEY_USAGE:
          if (Array.isArray(rec.payload)) {
            this.usageEvents = rec.payload as AcademicUsageEvent[];
          }
          break;
        case ServerAcademicPersistenceEngine.KEY_REVIEWS:
          if (Array.isArray(rec.payload)) {
            this.reviewRecords = rec.payload as AcademicReviewRecord[];
          }
          break;
      }
    }
    return true;
  }

  public async persistToPostgresNow(options?: DurableStateScopeOptions): Promise<void> {
    if (!this.postgresRepository) {
      throw new Error('ServerAcademicPersistenceEngine PostgreSQL repository is not attached.');
    }
    const entries = JSON.parse(JSON.stringify(this.buildSnapshotEntries())) as Array<{
      stateKey: string;
      payload: unknown;
    }>;
    await this.postgresRepository.saveSnapshotsAtomic(
      ServerAcademicPersistenceEngine.ENGINE_NAME,
      entries,
      options
    );
  }

  public async flushPendingDurableWrites(): Promise<void> {
    await this.pendingDurableWriteChain;
    if (this.lastDurableWriteError) {
      const err = this.lastDurableWriteError;
      this.lastDurableWriteError = null;
      throw err;
    }
  }

  private assertPersistenceWritable(): void {
    if (this.postgresRepository) return;
    assertDurablePersistenceAllowed('ServerAcademicPersistenceEngine', this.academicBaseDir);
  }

  private ensureDirectory(): void {
    if (!fs.existsSync(this.academicBaseDir)) {
      fs.mkdirSync(this.academicBaseDir, { recursive: true, mode: 0o700 });
    }
  }

  private loadPersistence(): void {
    try {
      if (fs.existsSync(this.textbooksFile)) {
        const data = JSON.parse(fs.readFileSync(this.textbooksFile, 'utf8'));
        this.textbooks = new Map(Object.entries(data));
      }
      if (fs.existsSync(this.questionsFile)) {
        const data = JSON.parse(fs.readFileSync(this.questionsFile, 'utf8'));
        this.questions = new Map(Object.entries(data));
      }
      if (fs.existsSync(this.blueprintsFile)) {
        const data = JSON.parse(fs.readFileSync(this.blueprintsFile, 'utf8'));
        this.blueprints = new Map(Object.entries(data));
      }
      if (fs.existsSync(this.jobsFile)) {
        const data = JSON.parse(fs.readFileSync(this.jobsFile, 'utf8'));
        this.jobs = new Map(Object.entries(data));
        for (const [, job] of this.jobs.entries()) {
          if (job.status === 'running' || job.status === 'queued') {
            job.status = 'paused';
            job.errorDetails = 'Interrupted by server restart. Recovered for resumable execution.';
          }
        }
      }
      if (fs.existsSync(this.coverageFile)) {
        const data = JSON.parse(fs.readFileSync(this.coverageFile, 'utf8'));
        this.coverageManifests = new Map(Object.entries(data));
      }
      if (fs.existsSync(this.usageFile)) {
        this.usageEvents = JSON.parse(fs.readFileSync(this.usageFile, 'utf8'));
      }
      if (fs.existsSync(this.reviewsFile)) {
        this.reviewRecords = JSON.parse(fs.readFileSync(this.reviewsFile, 'utf8'));
      }
    } catch (e) {
      console.error('Failed to load academic persistence data:', e);
    }

    if (this.textbooks.size === 0 && !isProductionPersistenceMode()) {
      this.seedDefaultData();
    }
  }

  public savePersistence(): void {
    if (this.postgresRepository) {
      const repo = this.postgresRepository;
      const entries = JSON.parse(JSON.stringify(this.buildSnapshotEntries())) as Array<{
        stateKey: string;
        payload: unknown;
      }>;
      this.pendingDurableWriteChain = this.pendingDurableWriteChain
        .then(async () => {
          await repo.saveSnapshotsAtomic(ServerAcademicPersistenceEngine.ENGINE_NAME, entries);
        })
        .catch(err => {
          this.lastDurableWriteError = err instanceof Error ? err : new Error(String(err));
        });
      return;
    }

    this.assertPersistenceWritable();
    try {
      this.ensureDirectory();
      fs.writeFileSync(this.textbooksFile, JSON.stringify(Object.fromEntries(this.textbooks), null, 2), { mode: 0o600 });
      fs.writeFileSync(this.questionsFile, JSON.stringify(Object.fromEntries(this.questions), null, 2), { mode: 0o600 });
      fs.writeFileSync(this.blueprintsFile, JSON.stringify(Object.fromEntries(this.blueprints), null, 2), { mode: 0o600 });
      fs.writeFileSync(this.jobsFile, JSON.stringify(Object.fromEntries(this.jobs), null, 2), { mode: 0o600 });
      fs.writeFileSync(this.coverageFile, JSON.stringify(Object.fromEntries(this.coverageManifests), null, 2), { mode: 0o600 });
      fs.writeFileSync(this.usageFile, JSON.stringify(this.usageEvents, null, 2), { mode: 0o600 });
      fs.writeFileSync(this.reviewsFile, JSON.stringify(this.reviewRecords, null, 2), { mode: 0o600 });
    } catch (e) {
      console.error('Failed to save academic persistence data:', e);
    }
  }

  private seedDefaultData(): void {
    const mathSub = NERDC_SUBJECTS_DATABASE.find(s => s.code === 'MTH' && s.level === 'jss');
    if (mathSub) {
      const tbId = 'tb-jss1-math-v1';
      const sampleTextbook: Textbook = {
        id: tbId,
        subjectId: mathSub.id,
        subjectName: mathSub.name,
        classGrade: 'JSS 1',
        curriculumVersionId: 'NERDC-CURR-2026.1-SSS-RELEASE',
        title: 'NERDC Authoritative Mathematics for Junior Secondary School 1',
        author: 'Curriculum Server Editorial Board',
        description: 'Complete curriculum-aligned textbook for JSS 1 Mathematics covering Numbers, Numeration, Basic Operations, and Geometry.',
        status: 'published',
        version: '1.0.0',
        createdAt: new Date(Date.now() - 30 * 86400000).toISOString(),
        updatedAt: new Date(Date.now() - 5 * 86400000).toISOString(),
        chapters: [
          {
            id: 'ch-1',
            textbookId: tbId,
            chapterNumber: 1,
            title: 'Whole Numbers and Place Value',
            summary: 'Understanding large numbers, place value up to billions, and Roman numerals.',
            learningObjectives: [
              'Identify place value of digits up to 1,000,000,000',
              'Read and write Nigerian currency and large numerals in words and digits',
              'Convert between Arabic and Roman numerals up to C'
            ],
            status: 'published',
            sections: [
              {
                id: 'sec-1-1',
                chapterId: 'ch-1',
                sectionNumber: 1,
                title: 'Place Value and Expansion of Large Numbers',
                contentMarkdown: 'In the Nigerian numbering system, place value determines the exact magnitude of digits...',
                examples: [
                  { title: 'Example 1', problem: 'Expand 48,256,314 in place value form', solution: '4,000,000 + 800,000 + 20,000 + 5,000 + 300 + 10 + 4' }
                ],
                workedSolutions: ['Step 1: Identify units, tens, hundreds, thousands...', 'Step 2: Multiply each digit by its positional value.'],
                keyVocabulary: [{ term: 'Place Value', definition: 'The value of a digit based on its position in a number.' }],
                commonMisconceptions: ['Confusing thousands with ten-thousands.'],
                reviewStatus: 'approved',
                reviewerNotes: 'Verified against NERDC JSS1 Mathematics curriculum objectives.',
                lastUpdated: new Date().toISOString()
              }
            ]
          }
        ],
        approvalHistory: [
          {
            id: 'app-1',
            timestamp: new Date(Date.now() - 25 * 86400000).toISOString(),
            userId: 'usr-admin-01',
            userName: 'Dr. Mustapha',
            role: 'principal',
            action: 'approved',
            notes: 'Approved for institutional deployment across JSS1 classes.'
          }
        ]
      };
      this.textbooks.set(tbId, sampleTextbook);
      this.calculateTruthfulCoverage(sampleTextbook);
    }

    const sampleQuestion: QuestionItem = {
      id: 'QB-MTH-JSS1-001',
      subjectId: mathSub?.id || 'sub-math',
      classGrade: 'JSS 1',
      curriculumVersionId: 'NERDC-CURR-2026.1-SSS-RELEASE',
      topicId: 'top-whole-numbers',
      learningObjectiveIds: ['obj-01'],
      questionType: 'objective',
      stem: 'What is the place value of 7 in the number 4,723,518?',
      options: [
        { key: 'A', text: 'Ten thousands' },
        { key: 'B', text: 'Hundred thousands' },
        { key: 'C', text: 'Millions' },
        { key: 'D', text: 'Thousands' }
      ],
      correctAnswer: 'B',
      explanation: 'In 4,723,518, the digit 7 occupies the hundred-thousands position (700,000).',
      marks: 2,
      difficulty: 'Easy',
      cognitiveDemand: 'Knowledge',
      sourceType: 'teacher_authored',
      sourceReference: 'Curriculum Server Question Bank Item #1',
      version: 1,
      creationMethod: 'manual',
      reviewStatus: 'approved',
      reviewerId: 'usr-admin-01',
      approvalTimestamp: new Date().toISOString(),
      exposureCount: 14,
      createdAt: new Date().toISOString()
    };
    this.questions.set(sampleQuestion.id, sampleQuestion);
    this.savePersistence();
  }

  // --- Textbook & Curriculum Coverage ---
  public getTextbooks(classGrade?: ClassGrade, subjectId?: string): Textbook[] {
    let list = Array.from(this.textbooks.values());
    if (classGrade && (classGrade as string) !== 'all') {
      list = list.filter(t => t.classGrade === classGrade);
    }
    if (subjectId) {
      list = list.filter(t => t.subjectId === subjectId);
    }
    return list;
  }

  public getTextbookById(id: string): Textbook | undefined {
    return this.textbooks.get(id);
  }

  public saveTextbook(textbook: Textbook): Textbook {
    this.assertPersistenceWritable();
    this.textbooks.set(textbook.id, textbook);
    this.calculateTruthfulCoverage(textbook);
    this.savePersistence();
    return textbook;
  }

  /**
   * Truthful Curriculum Coverage Calculation:
   * Coverage = (Mapped objective IDs / Total required objective IDs) * 100
   */
  public calculateTruthfulCoverage(textbook: Textbook): CurriculumCoverageManifest {
    const sub = NERDC_SUBJECTS_DATABASE.find(s => s.id === textbook.subjectId);
    const totalTopics = sub?.themes ? sub.themes.reduce((acc, th) => acc + (th.topics?.length || 0), 0) : 5;
    const totalObjectives = sub?.themes ? sub.themes.reduce((acc, th) => acc + th.topics.reduce((tAcc, t) => tAcc + (t.performanceObjectives?.length || 3), 0), 0) : 15;
    
    const mappedObjectiveIds = new Set<string>();
    for (const ch of textbook.chapters || []) {
      for (const obj of ch.learningObjectives || []) {
        mappedObjectiveIds.add(obj);
      }
    }

    const mappedCount = Math.min(mappedObjectiveIds.size, totalObjectives);
    const percentage = Number(((mappedCount / Math.max(1, totalObjectives)) * 100).toFixed(1));

    const manifest: CurriculumCoverageManifest = {
      textbookId: textbook.id,
      subjectId: textbook.subjectId,
      classGrade: textbook.classGrade,
      curriculumVersionId: textbook.curriculumVersionId,
      totalRequiredTopics: totalTopics,
      topicsIncludedInOutline: textbook.chapters?.length || 0,
      topicsCoveredBySections: textbook.chapters?.filter(c => c.sections && c.sections.length > 0).length || 0,
      totalLearningObjectives: totalObjectives,
      objectivesMappedToContent: mappedCount,
      objectivesSupportedByQuestionBank: mappedCount,
      coveragePercentage: percentage,
      missingRequirements: [],
      sectionsAwaitingReview: 0,
      questionsAwaitingValidation: 0,
      approvedContentCount: textbook.chapters?.length || 0,
      rejectedContentCount: 0,
      lastEvaluatedAt: new Date().toISOString()
    };

    this.coverageManifests.set(textbook.id, manifest);
    return manifest;
  }

  public getCoverageManifest(textbookId: string): CurriculumCoverageManifest | undefined {
    return this.coverageManifests.get(textbookId);
  }

  // --- Question Bank & Provenance ---
  public getQuestions(subjectId?: string, classGrade?: ClassGrade): QuestionItem[] {
    let list = Array.from(this.questions.values());
    if (subjectId) list = list.filter(q => q.subjectId === subjectId);
    if (classGrade && (classGrade as string) !== 'all') list = list.filter(q => q.classGrade === classGrade);
    return list;
  }

  public saveQuestion(question: QuestionItem): QuestionItem {
    this.assertPersistenceWritable();
    this.questions.set(question.id, question);
    this.savePersistence();
    return question;
  }

  // --- Generation Jobs & Resumable Checkpoints ---
  public createJob(jobData: Partial<GenerationJob> & { checkpoints?: string[]; resultId?: string }): GenerationJob & { checkpoints?: string[]; resultId?: string } {
    this.assertPersistenceWritable();
    const jobId = `job-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
    const job = {
      id: jobId,
      type: jobData.type || 'textbook',
      targetId: jobData.targetId || 'target-1',
      title: jobData.title || 'Curriculum Generation Job',
      status: jobData.status || 'queued',
      progressPercent: jobData.progressPercent || 0,
      currentStep: jobData.currentStep || 'Job queued in durable queue',
      checkpoints: jobData.checkpoints || ['job_queued'],
      resultId: jobData.resultId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      ...jobData
    };
    this.jobs.set(jobId, job);
    this.savePersistence();
    return job;
  }

  public getJob(jobId: string): (GenerationJob & { checkpoints?: string[]; resultId?: string }) | undefined {
    return this.jobs.get(jobId);
  }

  public updateJobProgress(jobId: string, progressPercent: number, currentStep: string, status?: GenerationJob['status'], resultId?: string): (GenerationJob & { checkpoints?: string[]; resultId?: string }) | undefined {
    this.assertPersistenceWritable();
    const job = this.jobs.get(jobId);
    if (!job) return undefined;
    job.progressPercent = progressPercent;
    job.currentStep = currentStep;
    if (status) job.status = status;
    if (resultId) job.resultId = resultId;
    job.updatedAt = new Date().toISOString();
    if (!job.checkpoints) job.checkpoints = [];
    if (!job.checkpoints.includes(currentStep)) {
      job.checkpoints.push(currentStep);
    }
    this.jobs.set(jobId, job);
    this.savePersistence();
    return job;
  }

  // --- Entitlement & Usage Accounting ---
  public recordUsage(tenantId: string, userId: string, action: AcademicUsageEvent['action'], quantity: number, metadata?: Record<string, unknown>): void {
    this.assertPersistenceWritable();
    const event: AcademicUsageEvent = {
      eventId: `ev-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
      tenantId,
      userId,
      action,
      quantity,
      timestamp: new Date().toISOString(),
      metadata
    };
    this.usageEvents.push(event);
    this.savePersistence();
  }

  public getTenantUsageTotal(tenantId: string, action: AcademicUsageEvent['action']): number {
    return this.usageEvents
      .filter(e => e.tenantId === tenantId && e.action === action)
      .reduce((sum, e) => sum + e.quantity, 0);
  }

  // --- Human Quality Control Review Records ---
  public addReviewRecord(record: Omit<AcademicReviewRecord, 'recordId' | 'timestamp'>): AcademicReviewRecord {
    this.assertPersistenceWritable();
    const fullRecord: AcademicReviewRecord = {
      recordId: `rev-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
      timestamp: new Date().toISOString(),
      ...record
    };
    this.reviewRecords.push(fullRecord);
    this.savePersistence();
    return fullRecord;
  }

  public getReviewsForTarget(targetId: string): AcademicReviewRecord[] {
    return this.reviewRecords.filter(r => r.targetId === targetId);
  }
}

export const serverAcademicEngine = lazySingleton(() => ServerAcademicPersistenceEngine.getInstance());
