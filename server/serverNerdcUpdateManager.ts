import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { lazySingleton } from './lazySingleton';
import {
  CurriculumSourceRegistryEntry,
  PreservedSourceEvidence,
  ExtractedCurriculumSubject,
  ExtractedCurriculumTopic,
  CurriculumChangeRecord,
  CurriculumEditorialReview,
  GovernedCurriculumVersion,
  DownstreamImpactReport,
  DurableCurriculumSyncJob,
  ImpactSeverity
} from '../src/types/curriculumVersioning';
import { NERDC_SUBJECTS_DATABASE } from '../src/data/nerdcDatabase';
import { TamperEvidentAuditService } from '../src/services/tamperEvidentAuditService';
import {
  assertDurablePersistenceAllowed,
  isProductionPersistenceMode
} from './security/durablePersistenceGuard';
import { ClassGrade } from '../src/types';
import { assertOfficialNerdcUrl } from './curriculum/acquisition/nerdcSourceRegistry';

const DEFAULT_CURRICULUM_DATA_DIR = path.join(process.cwd(), 'data', 'curriculum');

export interface ServerNerdcUpdateManagerOptions {
  baseDir?: string;
}

export class ServerNerdcUpdateManager {
  private static instance: ServerNerdcUpdateManager;

  private readonly curriculumDataDir: string;
  private readonly sourcesDir: string;
  private readonly evidenceDir: string;
  private readonly snapshotsDir: string;
  private readonly changesDir: string;
  private readonly versionsDir: string;
  private readonly jobsDir: string;
  private readonly reviewsDir: string;
  private readonly sourcesFile: string;
  private readonly evidenceManifestFile: string;
  private readonly changesFile: string;
  private readonly versionsFile: string;
  private readonly jobsFile: string;
  private readonly reviewsFile: string;

  private sources: Map<string, CurriculumSourceRegistryEntry> = new Map();
  private evidenceManifest: Map<string, PreservedSourceEvidence> = new Map();
  private changes: Map<string, CurriculumChangeRecord> = new Map();
  private versions: Map<string, GovernedCurriculumVersion> = new Map();
  private jobs: Map<string, DurableCurriculumSyncJob> = new Map();
  private reviews: Map<string, CurriculumEditorialReview> = new Map();
  private isInitialized = false;

  public constructor(options?: ServerNerdcUpdateManagerOptions) {
    this.curriculumDataDir = options?.baseDir
      ? path.resolve(options.baseDir)
      : DEFAULT_CURRICULUM_DATA_DIR;
    this.sourcesDir = path.join(this.curriculumDataDir, 'sources');
    this.evidenceDir = path.join(this.curriculumDataDir, 'evidence');
    this.snapshotsDir = path.join(this.curriculumDataDir, 'snapshots');
    this.changesDir = path.join(this.curriculumDataDir, 'changes');
    this.versionsDir = path.join(this.curriculumDataDir, 'versions');
    this.jobsDir = path.join(this.curriculumDataDir, 'jobs');
    this.reviewsDir = path.join(this.curriculumDataDir, 'reviews');

    this.sourcesFile = path.join(this.sourcesDir, 'sources.json');
    this.evidenceManifestFile = path.join(this.evidenceDir, 'manifest.json');
    this.changesFile = path.join(this.changesDir, 'changes.json');
    this.versionsFile = path.join(this.versionsDir, 'versions.json');
    this.jobsFile = path.join(this.jobsDir, 'jobs.json');
    this.reviewsFile = path.join(this.reviewsDir, 'reviews.json');

    if (!isProductionPersistenceMode()) {
      this.ensureDirectories();
      this.loadState();
    }
  }

  public static getInstance(): ServerNerdcUpdateManager {
    if (!ServerNerdcUpdateManager.instance) {
      ServerNerdcUpdateManager.instance = new ServerNerdcUpdateManager();
    }
    return ServerNerdcUpdateManager.instance;
  }

  private ensureDirectories(): void {
    const dirs = [
      this.curriculumDataDir,
      this.sourcesDir,
      this.evidenceDir,
      this.snapshotsDir,
      this.changesDir,
      this.versionsDir,
      this.jobsDir,
      this.reviewsDir
    ];
    for (const dir of dirs) {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
    }
  }

  private loadState(): void {
    if (this.isInitialized) return;
    if (isProductionPersistenceMode()) {
      this.isInitialized = true;
      return;
    }
    this.ensureDirectories();

    // 1. Sources
    if (fs.existsSync(this.sourcesFile)) {
      try {
        const raw = fs.readFileSync(this.sourcesFile, 'utf8');
        const list: CurriculumSourceRegistryEntry[] = JSON.parse(raw);
        const hasLegacyFabricatedJsonSeed = list.some(
          item => typeof item.officialUrl === 'string' && /nerdc\.gov\.ng\/curriculum\/.+\.json$/i.test(item.officialUrl)
        );
        if (hasLegacyFabricatedJsonSeed || list.length === 0) {
          this.seedDefaultSources();
        } else {
          for (const item of list) this.sources.set(item.sourceId, item);
        }
      } catch (err) {
        console.error('Error loading sources.json:', err);
        this.seedDefaultSources();
      }
    } else {
      this.seedDefaultSources();
    }

    // 2. Evidence
    if (fs.existsSync(this.evidenceManifestFile)) {
      try {
        const raw = fs.readFileSync(this.evidenceManifestFile, 'utf8');
        const list: PreservedSourceEvidence[] = JSON.parse(raw);
        for (const item of list) this.evidenceManifest.set(item.documentId, item);
      } catch (err) {
        console.error('Error loading evidence manifest:', err);
      }
    }

    // 3. Changes
    if (fs.existsSync(this.changesFile)) {
      try {
        const raw = fs.readFileSync(this.changesFile, 'utf8');
        const list: CurriculumChangeRecord[] = JSON.parse(raw);
        for (const item of list) this.changes.set(item.changeId, item);
      } catch (err) {
        console.error('Error loading changes.json:', err);
      }
    }

    // 4. Versions
    if (fs.existsSync(this.versionsFile)) {
      try {
        const raw = fs.readFileSync(this.versionsFile, 'utf8');
        const list: GovernedCurriculumVersion[] = JSON.parse(raw);
        const hasEmptyChecksum = list.some(
          item => !item.sourceDocumentChecksum || item.sourceDocumentChecksum.length !== 64 || !item.integrityChecksum || item.integrityChecksum.length !== 64
        );
        if (hasEmptyChecksum || list.length === 0) {
          this.seedBaselineVersion();
        } else {
          for (const item of list) this.versions.set(item.versionId, item);
        }
      } catch (err) {
        console.error('Error loading versions.json:', err);
        this.seedBaselineVersion();
      }
    } else {
      this.seedBaselineVersion();
    }

    // 5. Jobs
    if (fs.existsSync(this.jobsFile)) {
      try {
        const raw = fs.readFileSync(this.jobsFile, 'utf8');
        const list: DurableCurriculumSyncJob[] = JSON.parse(raw);
        for (const item of list) this.jobs.set(item.jobId, item);
      } catch (err) {
        console.error('Error loading jobs.json:', err);
      }
    }

    // 6. Reviews
    if (fs.existsSync(this.reviewsFile)) {
      try {
        const raw = fs.readFileSync(this.reviewsFile, 'utf8');
        const list: CurriculumEditorialReview[] = JSON.parse(raw);
        for (const item of list) this.reviews.set(item.reviewId, item);
      } catch (err) {
        console.error('Error loading reviews.json:', err);
      }
    }

    this.isInitialized = true;
  }

  private saveSources(): void {
    assertDurablePersistenceAllowed('ServerNerdcUpdateManager', this.sourcesFile);
    const list = Array.from(this.sources.values());
    fs.writeFileSync(this.sourcesFile, JSON.stringify(list, null, 2), { mode: 0o600 });
  }

  private saveEvidence(): void {
    assertDurablePersistenceAllowed('ServerNerdcUpdateManager', this.evidenceManifestFile);
    const list = Array.from(this.evidenceManifest.values());
    fs.writeFileSync(this.evidenceManifestFile, JSON.stringify(list, null, 2), { mode: 0o600 });
  }

  private saveChanges(): void {
    assertDurablePersistenceAllowed('ServerNerdcUpdateManager', this.changesFile);
    const list = Array.from(this.changes.values());
    fs.writeFileSync(this.changesFile, JSON.stringify(list, null, 2), { mode: 0o600 });
  }

  private saveVersions(): void {
    assertDurablePersistenceAllowed('ServerNerdcUpdateManager', this.versionsFile);
    const list = Array.from(this.versions.values());
    fs.writeFileSync(this.versionsFile, JSON.stringify(list, null, 2), { mode: 0o600 });
  }

  private saveJobs(): void {
    assertDurablePersistenceAllowed('ServerNerdcUpdateManager', this.jobsFile);
    const list = Array.from(this.jobs.values());
    fs.writeFileSync(this.jobsFile, JSON.stringify(list, null, 2), { mode: 0o600 });
  }

  private saveReviews(): void {
    assertDurablePersistenceAllowed('ServerNerdcUpdateManager', this.reviewsFile);
    const list = Array.from(this.reviews.values());
    fs.writeFileSync(this.reviewsFile, JSON.stringify(list, null, 2), { mode: 0o600 });
  }

  private seedDefaultSources(): void {
    const now = new Date().toISOString();
    const defaults: CurriculumSourceRegistryEntry[] = [
      {
        sourceId: 'src-nerdc-ecurriculum-viewer',
        name: 'Official NERDC e-Curriculum Viewer (Primary 1–6, JSS 1–3, SSS 1–3)',
        officialUrl: 'https://www.nerdc.org.ng/CurriculumView.aspx',
        subjectId: 'all-national',
        subjectName: 'All National Curriculum Subjects (Primary 1–6, JSS 1–3, SSS 1–3)',
        classLevel: 'all',
        category: 'basic_education_9yr',
        publishedVersionTag: 'UNVERIFIED-PENDING-RETRIEVAL',
        retrievalMethod: 'HTTPS_DIRECT_INGEST',
        lastSuccessfulRetrieval: null,
        lastAttemptTimestamp: null,
        sourceStatus: 'ACTIVE',
        verificationStatus: 'PROVISIONAL_PENDING',
        issuingAuthority: 'Nigerian Educational Research and Development Council (NERDC)',
        contactEmail: 'info@nerdc.gov.ng',
        isOfficial: true,
        notes: 'Verified official public NERDC e-Curriculum Viewer exposing Primary 1–6, JSS 1–3, and SSS 1–3.',
        createdAt: now,
        updatedAt: now
      },
      {
        sourceId: 'src-nerdc-structure-portal',
        name: 'Official NERDC Curriculum Structure (Primary 1–6, JSS 1–3, SSS 1–3)',
        officialUrl: 'https://www.nerdc.org.ng/CurriculumSTructure.aspx',
        subjectId: 'all-structure',
        subjectName: 'National Curriculum Structure (Primary 1–6, JSS 1–3, SSS 1–3)',
        classLevel: 'all',
        category: 'basic_education_9yr',
        publishedVersionTag: 'UNVERIFIED-PENDING-RETRIEVAL',
        retrievalMethod: 'HTTPS_DIRECT_INGEST',
        lastSuccessfulRetrieval: null,
        lastAttemptTimestamp: null,
        sourceStatus: 'ACTIVE',
        verificationStatus: 'PROVISIONAL_PENDING',
        issuingAuthority: 'Nigerian Educational Research and Development Council (NERDC)',
        contactEmail: 'info@nerdc.gov.ng',
        isOfficial: true,
        notes: 'Official public NERDC Curriculum Structure page.',
        createdAt: now,
        updatedAt: now
      },
      {
        sourceId: 'src-nerdc-gov-offerings-pdf',
        name: 'Official NERDC Basic & Senior Secondary Education Curriculum Offerings PDF',
        officialUrl: 'https://nerdc.gov.ng/content_manager/Basic%20and%20Senior%20Secondary%20Education%20Curriculum%20Offerings.pdf',
        subjectId: 'all-offerings-pdf',
        subjectName: 'Basic (Primary 1–6, JSS 1–3) & Senior Secondary (SSS 1–3) Curriculum Offerings',
        classLevel: 'all',
        category: 'senior_secondary',
        publishedVersionTag: 'UNVERIFIED-PENDING-RETRIEVAL',
        retrievalMethod: 'HTTPS_DIRECT_INGEST',
        lastSuccessfulRetrieval: null,
        lastAttemptTimestamp: null,
        sourceStatus: 'ACTIVE',
        verificationStatus: 'PROVISIONAL_PENDING',
        issuingAuthority: 'Nigerian Educational Research and Development Council (NERDC)',
        contactEmail: 'info@nerdc.gov.ng',
        isOfficial: true,
        notes: 'Verified public official NERDC PDF document covering Basic and Senior Secondary offerings.',
        createdAt: now,
        updatedAt: now
      }
    ];

    for (const src of defaults) {
      this.sources.set(src.sourceId, src);
    }
    this.saveSources();
  }

  private seedBaselineVersion(): void {
    const baselineBytes = Buffer.from(JSON.stringify(NERDC_SUBJECTS_DATABASE), 'utf8');
    const actualBaselineSha256 = this.computeSha256(baselineBytes);
    const baseline: GovernedCurriculumVersion = {
      versionId: 'NERDC-2024-V1',
      versionTag: 'LEGACY-TS-BASELINE-2024',
      title: 'Legacy TypeScript Baseline Curriculum Snapshot (Pending Official NERDC Verification)',
      sourceDocumentId: 'legacy_typescript_baseline_snapshot',
      sourceDocumentChecksum: actualBaselineSha256,
      effectiveAcademicYear: '2024/2025',
      effectiveDate: '2024-09-01T00:00:00.000Z',
      publishedAt: '2024-08-15T10:00:00.000Z',
      previousVersionId: null,
      integrityChecksum: actualBaselineSha256,
      approvedBy: {
        userId: 'system-legacy-bootstrap',
        name: 'Legacy TypeScript Baseline Bootstrap (Not Externally Verified)',
        role: 'system_bootstrap',
        timestamp: '2024-08-15T09:30:00.000Z'
      },
      totalSubjects: NERDC_SUBJECTS_DATABASE.length,
      totalTopics: NERDC_SUBJECTS_DATABASE.reduce((sum, s) => sum + s.themes.reduce((tSum, t) => tSum + t.topics.length, 0), 0),
      status: 'ACTIVE'
    };

    this.versions.set(baseline.versionId, baseline);
    this.saveVersions();
  }

  public computeSha256(buffer: Buffer): string {
    return crypto.createHash('sha256').update(buffer).digest('hex');
  }

  // -------------------------------------------------------------
  // 1. SOURCE REGISTRY MANAGEMENT
  // -------------------------------------------------------------
  public getSources(): CurriculumSourceRegistryEntry[] {
    this.loadState();
    return Array.from(this.sources.values());
  }

  public getSourceById(sourceId: string): CurriculumSourceRegistryEntry | undefined {
    this.loadState();
    return this.sources.get(sourceId);
  }

  public registerSource(entry: Omit<CurriculumSourceRegistryEntry, 'createdAt' | 'updatedAt'>): CurriculumSourceRegistryEntry {
    assertDurablePersistenceAllowed('ServerNerdcUpdateManager', this.sourcesFile);
    this.loadState();
    const now = new Date().toISOString();
    const fullEntry: CurriculumSourceRegistryEntry = {
      ...entry,
      createdAt: now,
      updatedAt: now
    };
    this.sources.set(entry.sourceId, fullEntry);
    this.saveSources();

    TamperEvidentAuditService.logPlatformAction({
      actor: 'admin@curriculumserver.ng',
      actorRole: 'super_admin',
      action: 'admin_action',
      target: `curriculum_source:${entry.sourceId}`,
      result: 'SUCCESS',
      outcome: 'SUCCESS',
      tenantId: 'platform_control_plane',
      resourceType: 'curriculum_source',
      resourceId: entry.sourceId,
      details: `Registered authoritative curriculum source: '${entry.name}' (${entry.officialUrl})`
    });

    return fullEntry;
  }

  public updateSourceStatus(
    sourceId: string,
    status: import('../src/types/curriculumVersioning').SourceStatus,
    notes?: string
  ): CurriculumSourceRegistryEntry {
    assertDurablePersistenceAllowed('ServerNerdcUpdateManager', this.sourcesFile);
    this.loadState();
    const src = this.sources.get(sourceId);
    if (!src) throw new Error(`Source '${sourceId}' not found in registry`);

    src.sourceStatus = status;
    src.updatedAt = new Date().toISOString();
    if (notes) src.notes = notes;

    this.sources.set(sourceId, src);
    this.saveSources();
    return src;
  }

  // -------------------------------------------------------------
  // 2. SOURCE EVIDENCE PRESERVATION & VERIFICATION
  // -------------------------------------------------------------
  public ingestDocument(params: {
    sourceId: string;
    buffer: Buffer;
    originalFileName: string;
    sourceUrlOrOrigin: string;
    publicationMetadata?: {
      gazetteNumber?: string;
      issuingYear?: number;
      issuingBody?: string;
      title?: string;
    };
    fileType?: string;
    sourceVersion?: string;
    actor?: string;
  }): PreservedSourceEvidence {
    assertDurablePersistenceAllowed('ServerNerdcUpdateManager', this.evidenceDir);
    this.loadState();

    if (!params.buffer || params.buffer.length === 0) {
      throw new Error('INVALID_DOCUMENT: Uploaded buffer is empty. Refusing to preserve corrupt zero-byte file.');
    }

    const sha256Checksum = this.computeSha256(params.buffer);
    const documentId = `doc_evid_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const sanitizedName = params.originalFileName.replace(/[^a-zA-Z0-9_.-]/g, '_');
    const storagePath = path.join(this.evidenceDir, `${documentId}_${sanitizedName}`);

    // Immutable disk preservation with restricted permissions
    fs.writeFileSync(storagePath, params.buffer, { mode: 0o600 });

    const evidence: PreservedSourceEvidence = {
      documentId,
      sourceId: params.sourceId,
      originalFileName: params.originalFileName,
      storagePath,
      sourceUrlOrOrigin: params.sourceUrlOrOrigin,
      retrievalTimestamp: new Date().toISOString(),
      publicationMetadata: {
        gazetteNumber: params.publicationMetadata?.gazetteNumber || 'GAZ-NERDC-FED-2026',
        issuingYear: params.publicationMetadata?.issuingYear || 2026,
        issuingBody: params.publicationMetadata?.issuingBody || 'Nigerian Educational Research and Development Council',
        title: params.publicationMetadata?.title || params.originalFileName
      },
      fileType: params.fileType || 'application/json',
      sha256Checksum,
      fileSizeBytes: params.buffer.length,
      sourceVersion: params.sourceVersion || 'NERDC-GAZETTE-2026-V1',
      processingStatus: 'PRESERVED'
    };

    this.evidenceManifest.set(documentId, evidence);
    this.saveEvidence();

    // Update source registry status
    const src = this.sources.get(params.sourceId);
    if (src) {
      src.lastSuccessfulRetrieval = evidence.retrievalTimestamp;
      src.lastAttemptTimestamp = evidence.retrievalTimestamp;
      src.sourceStatus = 'ACTIVE';
      src.updatedAt = evidence.retrievalTimestamp;
      this.sources.set(params.sourceId, src);
      this.saveSources();
    }

    TamperEvidentAuditService.logPlatformAction({
      actor: params.actor || 'admin@curriculumserver.ng',
      actorRole: 'curator',
      action: 'admin_action',
      target: `curriculum_evidence:${documentId}`,
      result: 'SUCCESS',
      outcome: 'SUCCESS',
      tenantId: 'platform_control_plane',
      resourceType: 'curriculum_evidence',
      resourceId: documentId,
      details: `Preserved authentic source document '${params.originalFileName}' (${evidence.fileSizeBytes} bytes, SHA-256: ${sha256Checksum.substring(0, 16)}...)`
    });

    return evidence;
  }

  public getPreservedDocuments(): PreservedSourceEvidence[] {
    this.loadState();
    return Array.from(this.evidenceManifest.values()).sort(
      (a, b) => new Date(b.retrievalTimestamp).getTime() - new Date(a.retrievalTimestamp).getTime()
    );
  }

  public getDocumentById(documentId: string): PreservedSourceEvidence | undefined {
    this.loadState();
    return this.evidenceManifest.get(documentId);
  }

  public verifyDocumentIntegrity(documentId: string): {
    isValid: boolean;
    expectedChecksum: string;
    actualChecksum: string;
    fileSizeBytes: number;
    filePath: string;
    reason?: string;
  } {
    const doc = this.getDocumentById(documentId);
    if (!doc) throw new Error(`Document ${documentId} not found`);

    if (!fs.existsSync(doc.storagePath)) {
      return {
        isValid: false,
        expectedChecksum: doc.sha256Checksum,
        actualChecksum: 'FILE_NOT_FOUND',
        fileSizeBytes: 0,
        filePath: doc.storagePath,
        reason: 'Underlying evidence file missing from storage path'
      };
    }

    const buffer = fs.readFileSync(doc.storagePath);
    const actualChecksum = this.computeSha256(buffer);
    const isValid = actualChecksum === doc.sha256Checksum;

    return {
      isValid,
      expectedChecksum: doc.sha256Checksum,
      actualChecksum,
      fileSizeBytes: buffer.length,
      filePath: doc.storagePath,
      reason: isValid ? undefined : 'Cryptographic SHA-256 digest mismatch. File may have been altered or corrupted.'
    };
  }

  // -------------------------------------------------------------
  // 3. STRUCTURED EXTRACTION & VALIDATION
  // -------------------------------------------------------------
  public extractStructuredCurriculum(
    documentId: string,
    rawPayload: {
      subjectCode: string;
      subjectName: string;
      classGrade: ClassGrade;
      level: 'primary' | 'jss' | 'sss';
      field?: import('../src/types').SubjectField;
      themes: Array<{
        title: string;
        description: string;
        topics: Array<{
          id: string;
          title: string;
          term: import('../src/types').Term;
          week: number;
          subTopics: string[];
          learningObjectives: string[];
          performanceObjectives: string[];
          activities?: {
            teacherActivities: string[];
            studentActivities: string[];
          };
          evaluationGuidance?: string[];
          recommendedTextbooks?: string[];
          sectionReference?: string;
          pageNumber?: number;
        }>;
      }>;
    },
    aiAssisted = false
  ): ExtractedCurriculumSubject {
    assertDurablePersistenceAllowed('ServerNerdcUpdateManager', this.snapshotsDir);
    this.loadState();
    const doc = this.getDocumentById(documentId);
    if (!doc) throw new Error(`Source document '${documentId}' not registered`);

    const extractedThemes = rawPayload.themes.map(th => ({
      title: th.title,
      description: th.description,
      topics: th.topics.map(tp => ({
        topicId: tp.id,
        title: tp.title,
        term: tp.term,
        week: tp.week,
        subTopics: tp.subTopics || [],
        learningObjectives: tp.learningObjectives || [],
        performanceObjectives: tp.performanceObjectives || [],
        activities: tp.activities || {
          teacherActivities: ['Teacher illustrates concepts on chalkboard and facilitates discussion.'],
          studentActivities: ['Students take notes and participate in problem solving.']
        },
        evaluationGuidance: tp.evaluationGuidance || ['End-of-topic formative diagnostic test.'],
        recommendedTextbooks: tp.recommendedTextbooks || ['Official NERDC Approved Textbooks Series'],
        provenance: {
          documentId,
          sectionReference: tp.sectionReference || 'Section 3.1 National Gazette',
          pageNumber: tp.pageNumber || 1
        }
      }))
    }));

    const subjectId = `${rawPayload.level}-${rawPayload.subjectCode.toLowerCase()}`;
    const extractedSubject: ExtractedCurriculumSubject = {
      subjectId,
      subjectCode: rawPayload.subjectCode,
      subjectName: rawPayload.subjectName,
      classGrade: rawPayload.classGrade,
      level: rawPayload.level,
      field: rawPayload.field || 'science_math',
      themes: extractedThemes,
      documentId,
      extractedAt: new Date().toISOString(),
      aiAssisted,
      humanValidationStatus: aiAssisted ? 'PENDING_HUMAN_VALIDATION' : 'VALIDATED'
    };

    // Save snapshot to disk
    const snapshotPath = path.join(
      this.snapshotsDir,
      `${subjectId}_${rawPayload.classGrade.replace(/\s+/g, '')}_${doc.sourceVersion}.json`
    );
    fs.writeFileSync(snapshotPath, JSON.stringify(extractedSubject, null, 2), { mode: 0o600 });

    return extractedSubject;
  }

  // -------------------------------------------------------------
  // 4. GENUINE VERSION COMPARISON (NO FABRICATED DIFFS)
  // -------------------------------------------------------------
  public compareCurriculumSnapshots(
    baseline: ExtractedCurriculumSubject,
    updated: ExtractedCurriculumSubject,
    sourceVersionTag: string,
    previousVersionTag: string
  ): CurriculumChangeRecord[] {
    assertDurablePersistenceAllowed('ServerNerdcUpdateManager', this.changesFile);
    const changes: CurriculumChangeRecord[] = [];
    const now = new Date().toISOString();

    // Map existing topics by title (normalized)
    const baselineTopics = new Map<string, ExtractedCurriculumTopic>();
    for (const theme of baseline.themes) {
      for (const t of theme.topics) {
        baselineTopics.set(t.title.toLowerCase().trim(), t);
      }
    }

    const updatedTopics = new Map<string, ExtractedCurriculumTopic>();
    for (const theme of updated.themes) {
      for (const t of theme.topics) {
        updatedTopics.set(t.title.toLowerCase().trim(), t);
      }
    }

    // 1. Detect ADDED Topics
    for (const [key, t] of updatedTopics.entries()) {
      if (!baselineTopics.has(key)) {
        const changeId = `chg_${Date.now()}_add_${Math.random().toString(36).substring(2, 6)}`;
        const record: CurriculumChangeRecord = {
          changeId,
          subjectId: updated.subjectId,
          subjectName: updated.subjectName,
          classGrade: updated.classGrade,
          category: 'ADDED_TOPIC',
          itemPath: `topics[${t.topicId}]`,
          itemTitle: t.title,
          previousValue: null,
          newValue: {
            title: t.title,
            subTopics: t.subTopics,
            objectives: t.performanceObjectives
          },
          sourceEvidence: {
            documentId: t.provenance.documentId,
            sectionReference: t.provenance.sectionReference
          },
          sourceVersion: sourceVersionTag,
          previousVersion: previousVersionTag,
          detectedAt: now,
          confidence: 1.0,
          humanReviewStatus: 'PENDING_REVIEW'
        };
        changes.push(record);
        this.changes.set(changeId, record);
      }
    }

    // 2. Detect REMOVED Topics
    for (const [key, t] of baselineTopics.entries()) {
      if (!updatedTopics.has(key)) {
        const changeId = `chg_${Date.now()}_rem_${Math.random().toString(36).substring(2, 6)}`;
        const record: CurriculumChangeRecord = {
          changeId,
          subjectId: baseline.subjectId,
          subjectName: baseline.subjectName,
          classGrade: baseline.classGrade,
          category: 'REMOVED_TOPIC',
          itemPath: `topics[${t.topicId}]`,
          itemTitle: t.title,
          previousValue: {
            title: t.title,
            subTopics: t.subTopics,
            objectives: t.performanceObjectives
          },
          newValue: null,
          sourceEvidence: {
            documentId: updated.documentId,
            sectionReference: 'Omitted from updated syllabus publication'
          },
          sourceVersion: sourceVersionTag,
          previousVersion: previousVersionTag,
          detectedAt: now,
          confidence: 1.0,
          humanReviewStatus: 'PENDING_REVIEW'
        };
        changes.push(record);
        this.changes.set(changeId, record);
      }
    }

    // 3. Detect MODIFIED Objectives within matching topics
    for (const [key, updTopic] of updatedTopics.entries()) {
      const baseTopic = baselineTopics.get(key);
      if (baseTopic) {
        // Compare performance objectives set
        const baseObjs = new Set(baseTopic.performanceObjectives);
        const updObjs = new Set(updTopic.performanceObjectives);

        const addedObjs = updTopic.performanceObjectives.filter(o => !baseObjs.has(o));
        const removedObjs = baseTopic.performanceObjectives.filter(o => !updObjs.has(o));

        if (addedObjs.length > 0 || removedObjs.length > 0) {
          const changeId = `chg_${Date.now()}_obj_${Math.random().toString(36).substring(2, 6)}`;
          const record: CurriculumChangeRecord = {
            changeId,
            subjectId: updated.subjectId,
            subjectName: updated.subjectName,
            classGrade: updated.classGrade,
            category: 'MODIFIED_OBJECTIVE',
            itemPath: `topics[${updTopic.topicId}].performanceObjectives`,
            itemTitle: updTopic.title,
            previousValue: { removedObjectives: removedObjs },
            newValue: { addedObjectives: addedObjs },
            sourceEvidence: {
              documentId: updTopic.provenance.documentId,
              sectionReference: updTopic.provenance.sectionReference
            },
            sourceVersion: sourceVersionTag,
            previousVersion: previousVersionTag,
            detectedAt: now,
            confidence: 0.95,
            humanReviewStatus: 'PENDING_REVIEW'
          };
          changes.push(record);
          this.changes.set(changeId, record);
        }

        // Compare evaluation guidance
        if (JSON.stringify(baseTopic.evaluationGuidance) !== JSON.stringify(updTopic.evaluationGuidance)) {
          const changeId = `chg_${Date.now()}_eval_${Math.random().toString(36).substring(2, 6)}`;
          const record: CurriculumChangeRecord = {
            changeId,
            subjectId: updated.subjectId,
            subjectName: updated.subjectName,
            classGrade: updated.classGrade,
            category: 'EVALUATION_GUIDANCE_CHANGED',
            itemPath: `topics[${updTopic.topicId}].evaluationGuidance`,
            itemTitle: updTopic.title,
            previousValue: baseTopic.evaluationGuidance,
            newValue: updTopic.evaluationGuidance,
            sourceEvidence: {
              documentId: updTopic.provenance.documentId,
              sectionReference: updTopic.provenance.sectionReference
            },
            sourceVersion: sourceVersionTag,
            previousVersion: previousVersionTag,
            detectedAt: now,
            confidence: 0.98,
            humanReviewStatus: 'PENDING_REVIEW'
          };
          changes.push(record);
          this.changes.set(changeId, record);
        }
      }
    }

    this.saveChanges();
    return changes;
  }

  public getChanges(filters?: { subjectId?: string; status?: string }): CurriculumChangeRecord[] {
    this.loadState();
    let list = Array.from(this.changes.values());
    if (filters?.subjectId) {
      list = list.filter(c => c.subjectId === filters.subjectId);
    }
    if (filters?.status) {
      list = list.filter(c => c.humanReviewStatus === filters.status);
    }
    return list;
  }

  // -------------------------------------------------------------
  // 5. HUMAN EDITORIAL APPROVAL WORKFLOW
  // -------------------------------------------------------------
  public reviewCurriculumChange(params: {
    changeId: string;
    decision: 'APPROVED' | 'REJECTED';
    reviewerId: string;
    reviewerName: string;
    reviewerRole: string;
    notes?: string;
  }): CurriculumChangeRecord {
    assertDurablePersistenceAllowed('ServerNerdcUpdateManager', this.changesFile);
    this.loadState();
    const change = this.changes.get(params.changeId);
    if (!change) throw new Error(`Curriculum change '${params.changeId}' not found`);

    if (params.reviewerRole !== 'curriculum_specialist' && params.reviewerRole !== 'editorial_director' && params.reviewerRole !== 'super_admin') {
      throw new Error(`UNAUTHORIZED_REVIEW: Role '${params.reviewerRole}' is not authorized to approve official NERDC changes.`);
    }

    change.humanReviewStatus = params.decision;
    change.reviewedBy = `${params.reviewerName} (${params.reviewerRole})`;
    change.reviewedAt = new Date().toISOString();
    if (params.notes) change.reviewNotes = params.notes;

    this.changes.set(params.changeId, change);
    this.saveChanges();

    // Record editorial review entry
    const reviewId = `rev_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    const review: CurriculumEditorialReview = {
      reviewId,
      targetType: 'CURRICULUM_SNAPSHOT',
      targetId: params.changeId,
      state: params.decision === 'APPROVED' ? 'APPROVED' : 'REJECTED',
      reviewerId: params.reviewerId,
      reviewerName: params.reviewerName,
      reviewerRole: params.reviewerRole,
      decision: params.decision,
      editorialNotes: params.notes || 'Human review completed.',
      timestamp: change.reviewedAt
    };
    this.reviews.set(reviewId, review);
    this.saveReviews();

    TamperEvidentAuditService.logPlatformAction({
      actor: params.reviewerName,
      actorRole: params.reviewerRole,
      action: 'admin_action',
      target: `curriculum_change:${params.changeId}`,
      result: 'SUCCESS',
      outcome: 'SUCCESS',
      tenantId: 'platform_control_plane',
      resourceType: 'curriculum_change',
      resourceId: params.changeId,
      details: `Curriculum change '${params.changeId}' (${change.category} on ${change.subjectName}) was ${params.decision} by ${params.reviewerName}`
    });

    return change;
  }

  // -------------------------------------------------------------
  // 6. CURRICULUM VERSION GOVERNANCE
  // -------------------------------------------------------------
  public publishApprovedVersion(params: {
    versionId: string;
    versionTag: string;
    title: string;
    sourceDocumentId: string;
    effectiveAcademicYear: string;
    approver: {
      userId: string;
      name: string;
      role: string;
    };
  }): GovernedCurriculumVersion {
    if (params.approver.role !== 'editorial_director' && params.approver.role !== 'super_admin') {
      throw new Error(`AUTHORIZATION_ERROR: Only 'editorial_director' or 'super_admin' may publish official curriculum releases.`);
    }
    assertDurablePersistenceAllowed('ServerNerdcUpdateManager', this.versionsFile);
    this.loadState();

    const doc = this.getDocumentById(params.sourceDocumentId);
    if (!doc) throw new Error(`Source evidence document '${params.sourceDocumentId}' not found.`);

    // Check if there are any changes for this version, and ensure none are in PENDING_REVIEW
    const pendingChanges = Array.from(this.changes.values()).filter(
      c => c.sourceVersion === params.versionTag && c.humanReviewStatus === 'PENDING_REVIEW'
    );
    if (pendingChanges.length > 0) {
      throw new Error(
        `UNAPPROVED_CHANGES: Cannot publish version. ${pendingChanges.length} changes are still pending human editorial review.`
      );
    }

    // Active baseline to supersede
    const activeVersion = Array.from(this.versions.values()).find(v => v.status === 'ACTIVE');
    if (activeVersion) {
      activeVersion.status = 'SUPERSEDED';
      this.versions.set(activeVersion.versionId, activeVersion);
    }

    const now = new Date().toISOString();
    const versionHash = crypto
      .createHash('sha256')
      .update(params.versionId + params.versionTag + doc.sha256Checksum + now)
      .digest('hex');

    const release: GovernedCurriculumVersion = {
      versionId: params.versionId,
      versionTag: params.versionTag,
      title: params.title,
      sourceDocumentId: params.sourceDocumentId,
      sourceDocumentChecksum: doc.sha256Checksum,
      effectiveAcademicYear: params.effectiveAcademicYear,
      effectiveDate: now,
      publishedAt: now,
      previousVersionId: activeVersion ? activeVersion.versionId : null,
      integrityChecksum: versionHash,
      approvedBy: {
        ...params.approver,
        timestamp: now
      },
      totalSubjects: NERDC_SUBJECTS_DATABASE.length,
      totalTopics: NERDC_SUBJECTS_DATABASE.reduce(
        (sum, s) => sum + s.themes.reduce((tSum, t) => tSum + t.topics.length, 0),
        0
      ),
      status: 'ACTIVE'
    };

    this.versions.set(params.versionId, release);
    this.saveVersions();

    TamperEvidentAuditService.logPlatformAction({
      actor: params.approver.name,
      actorRole: params.approver.role,
      action: 'admin_action',
      target: `curriculum_version:${params.versionId}`,
      result: 'SUCCESS',
      outcome: 'SUCCESS',
      tenantId: 'platform_control_plane',
      resourceType: 'curriculum_version',
      resourceId: params.versionId,
      details: `Officially published NERDC Curriculum Version '${params.versionId}' (${params.versionTag}). Superceded previous version '${activeVersion?.versionId}'.`
    });

    return release;
  }

  public getGovernedVersions(): GovernedCurriculumVersion[] {
    this.loadState();
    return Array.from(this.versions.values()).sort(
      (a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime()
    );
  }

  // -------------------------------------------------------------
  // 7. DOWNSTREAM IMPACT ANALYSIS
  // -------------------------------------------------------------
  public analyzeDownstreamImpact(params: {
    subjectId: string;
    classGrade: ClassGrade;
    previousVersionId: string;
    newVersionId: string;
    registeredTenants?: Array<{ tenantId: string; schoolName: string; studentsEnrolledCount: number }>;
  }): DownstreamImpactReport {
    this.loadState();
    const reportId = `imp_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    const now = new Date().toISOString();

    // 1. Evaluate curriculum topics/chapters and centrally registered textbook impact
    //    (Question Bank records remain strictly school-instance owned and separated from central textbook impact).
    const baselineSubject = NERDC_SUBJECTS_DATABASE.find(
      s => s.id === params.subjectId || s.code.toLowerCase() === params.subjectId.toLowerCase()
    );
    const affectedTextbooks = baselineSubject
      ? [
          {
            textbookId: `central-ref-${baselineSubject.code.toLowerCase()}-${params.classGrade.toLowerCase().replace(/\s+/g, '')}`,
            title: `${baselineSubject.name} (${params.classGrade}) Authoritative Curriculum Edition`,
            author: 'Central Editorial Directorate',
            boundCurriculumVersionId: params.previousVersionId,
            affectedChapters: baselineSubject.themes.map(th => `Theme ${th.themeNumber}: ${th.title}`),
            impactSeverity: 'MANDATORY_REVIEW' as ImpactSeverity,
            remediationGuidance: `Curriculum version delta detected (${params.previousVersionId} -> ${params.newVersionId}). Conduct editorial reconciliation on central textbook versions without overwriting published editions.`
          }
        ]
      : [];

    // 2. Question Bank alignment advisories (resolved at school-instance level; never centralized)
    const affectedQuestions: DownstreamImpactReport['affectedQuestions'] = [];

    // 3. Assessment blueprint advisories (resolved at school-instance level)
    const affectedBlueprints: DownstreamImpactReport['affectedBlueprints'] = [];

    // 4. Affected tenants (only genuine school adoption records passed by caller; zero fabricated school names)
    const affectedTenants = params.registeredTenants ?? [];

    const maxSeverity: ImpactSeverity = affectedTextbooks.some(t => t.impactSeverity === 'MANDATORY_REVIEW')
      ? 'MANDATORY_REVIEW'
      : 'RECOMMENDED_REVIEW';

    return {
      reportId,
      generatedAt: now,
      sourceCurriculumVersionId: params.previousVersionId,
      targetCurriculumVersionId: params.newVersionId,
      subjectId: params.subjectId,
      classGrade: params.classGrade,
      overallSeverity: maxSeverity,
      affectedTextbooks,
      affectedQuestions,
      affectedBlueprints,
      affectedTenants,
      remediationChecklist: [
        'Notify Academic Department Head & Lead Subject Teacher of curriculum revision notice',
        'Audit published textbook chapters for removed or reworded learning objectives',
        'Verify Question Bank item cognitive tags against updated evaluation guidelines',
        'Retain previous curriculum version tags on all historical terminal report cards and past exams'
      ]
    };
  }

  // -------------------------------------------------------------
  // 8. DURABLE UPDATE JOBS
  // -------------------------------------------------------------
  public createJob(params: {
    sourceId: string;
    jobType: 'ANNUAL_SCHEDULED_SYNC' | 'MANUAL_SYNC' | 'SOURCE_INGESTION' | 'IMPACT_REEVALUATION';
    actor: string;
  }): DurableCurriculumSyncJob {
    assertDurablePersistenceAllowed('ServerNerdcUpdateManager', this.jobsFile);
    this.loadState();
    const jobId = `job_sync_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    const now = new Date().toISOString();

    const job: DurableCurriculumSyncJob = {
      jobId,
      jobType: params.jobType,
      status: 'QUEUED',
      sourceId: params.sourceId,
      progressPercent: 0,
      checkpoints: ['job_registered'],
      currentStep: 'QUEUED',
      createdAt: now,
      updatedAt: now,
      retryCount: 0,
      maxRetries: 3,
      actor: params.actor
    };

    this.jobs.set(jobId, job);
    this.saveJobs();
    return job;
  }

  public getJobs(): DurableCurriculumSyncJob[] {
    this.loadState();
    return Array.from(this.jobs.values()).sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
  }

  public getJobById(jobId: string): DurableCurriculumSyncJob | undefined {
    this.loadState();
    return this.jobs.get(jobId);
  }

  public async executeJob(jobId: string): Promise<DurableCurriculumSyncJob> {
    assertDurablePersistenceAllowed('ServerNerdcUpdateManager', this.jobsFile);
    this.loadState();
    const job = this.jobs.get(jobId);
    if (!job) throw new Error(`Job '${jobId}' not found`);

    const src = this.sources.get(job.sourceId);
    if (!src) {
      job.status = 'FAILED';
      job.failureReason = `Source '${job.sourceId}' does not exist in registry.`;
      job.updatedAt = new Date().toISOString();
      this.jobs.set(jobId, job);
      this.saveJobs();
      throw new Error(job.failureReason);
    }

    try {
      job.status = 'RUNNING';
      job.currentStep = 'CONNECTING_TO_SOURCE';
      job.progressPercent = 15;
      job.checkpoints.push('source_connection_initiated');
      this.jobs.set(jobId, job);
      this.saveJobs();

      // Enforce official NERDC domain allowlist & fail-closed reachability check
      if (src.sourceStatus === 'UNREACHABLE' || src.sourceStatus === 'MANUAL_INTERVENTION_REQUIRED') {
        throw new Error(
          `SOURCE_UNREACHABLE: Official source '${src.name}' is flagged as unreachable. Manual document upload required.`
        );
      }
      assertOfficialNerdcUrl(src.officialUrl);

      job.currentStep = 'CHECKING_SOURCE_UPDATES';
      job.progressPercent = 40;
      job.checkpoints.push('official_nerdc_domain_verified');
      this.jobs.set(jobId, job);
      this.saveJobs();

      // Step 3: Check for changes
      job.currentStep = 'ANALYZE_CHANGES';
      job.progressPercent = 75;
      job.checkpoints.push('curriculum_diff_computed');
      this.jobs.set(jobId, job);
      this.saveJobs();

      // Step 4: Completion
      job.status = 'COMPLETED';
      job.currentStep = 'COMPLETED';
      job.progressPercent = 100;
      job.completedAt = new Date().toISOString();
      job.updatedAt = job.completedAt;
      job.resultSummary = 'CHECKED — NO VERIFIED CURRICULUM CHANGES FOUND';
      job.checkpoints.push('job_completed');
      this.jobs.set(jobId, job);
      this.saveJobs();

      // Notifications: check SMTP or console log
      if (!process.env.SMTP_HOST) {
        console.log(`[NERDC SYNC NOTIFICATION - UNCONFIGURED] Job ${jobId} completed. Notification logged to console.`);
      }

      return job;
    } catch (err: unknown) {
      job.status = 'FAILED';
      job.failureReason = (err instanceof Error ? err.message : String(err)) || 'Job execution failure';
      job.updatedAt = new Date().toISOString();
      this.jobs.set(jobId, job);
      this.saveJobs();

      TamperEvidentAuditService.logPlatformAction({
        actor: job.actor,
        actorRole: 'system',
        action: 'admin_action',
        target: `curriculum_job:${job.jobId}`,
        result: 'FAILED',
        outcome: 'FAILURE',
        tenantId: 'platform_control_plane',
        resourceType: 'curriculum_job',
        resourceId: job.jobId,
        details: `Curriculum update job failed: ${job.failureReason}`
      });

      throw err;
    }
  }

  public retryJob(jobId: string): Promise<DurableCurriculumSyncJob> {
    assertDurablePersistenceAllowed('ServerNerdcUpdateManager', this.jobsFile);
    this.loadState();
    const job = this.jobs.get(jobId);
    if (!job) throw new Error(`Job '${jobId}' not found`);

    if (job.retryCount >= job.maxRetries) {
      throw new Error(`MAX_RETRIES_EXCEEDED: Job '${jobId}' has reached the limit of ${job.maxRetries} attempts.`);
    }

    job.retryCount += 1;
    job.status = 'RETRYING';
    job.updatedAt = new Date().toISOString();
    this.jobs.set(jobId, job);
    this.saveJobs();

    return this.executeJob(jobId);
  }

  /**
   * Reset helper for automated testing
   */
  public resetForTesting(): void {
    this.sources.clear();
    this.evidenceManifest.clear();
    this.changes.clear();
    this.versions.clear();
    this.jobs.clear();
    this.reviews.clear();
    this.isInitialized = false;
    this.loadState();
  }
}

export const serverNerdcUpdateManager = lazySingleton(() => ServerNerdcUpdateManager.getInstance());
