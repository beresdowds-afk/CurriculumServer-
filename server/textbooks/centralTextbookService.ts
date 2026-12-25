import type { GovernedIllustrationMetadata } from '../../packages/shared-types/src/textbookGovernance';
import type { DatabasePool } from '../db/postgres';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import type { CentralAiGatewayService } from '../ai/gatewayService';
import {
  CurriculumRetrievalAdapter,
  type CurriculumRetrievalPort
} from '../curriculum/centralCurriculumAdapters';
import { CentralCurriculumRepository } from '../curriculum/centralCurriculumRepository';
import type { PaginatedResult } from '../curriculum/centralCurriculumTypes';
import { CentralTextbookCoverageService } from './centralTextbookCoverageService';
import { CentralTextbookEditorialService } from './centralTextbookEditorialService';
import { CentralTextbookGenerationService, type TextbookAiAdapter } from './centralTextbookGenerationService';
import { GeminiTextbookOperationalAdapter } from './geminiTextbookAdapter';
import { CentralTextbookPublishingService } from './centralTextbookPublishingService';
import { CentralTextbookError, CentralTextbookRepository } from './centralTextbookRepository';
import {
  createTextbookStorageProvider,
  type TextbookStorageProvider
} from './centralTextbookStorage';
import {
  TextbookGovernanceRepository,
  type TextbookGovernanceRepositoryContract
} from './textbookGovernanceRepository';
import { TextbookIllustrationService } from './textbookIllustrationService';
import { TextbookGenerationJobWorker } from './textbookJobWorker';
import { TextbookObservabilityTracker } from './textbookObservability';
import type {
  CentralTextbookCoverageManifest,
  CentralTextbookDetail,
  CentralTextbookFilterParams,
  CentralTextbookGenerationJob,
  CentralTextbookMediaAsset,
  CentralTextbookSummary,
  CentralTextbookVersionRecord
} from './centralTextbookTypes';

export class CentralTextbookService {
  readonly repository: CentralTextbookRepository;
  readonly governance: TextbookGovernanceRepositoryContract;
  readonly illustrations: TextbookIllustrationService;
  readonly coverage: CentralTextbookCoverageService;
  readonly editorial: CentralTextbookEditorialService;
  readonly publishing: CentralTextbookPublishingService;
  readonly generation: CentralTextbookGenerationService;
  readonly storage: TextbookStorageProvider;
  readonly observability: TextbookObservabilityTracker;
  readonly worker: TextbookGenerationJobWorker;

  constructor(
    pool: DatabasePool,
    options: {
      storage?: TextbookStorageProvider;
      curriculumPort?: CurriculumRetrievalPort;
      curriculumRepo?: CentralCurriculumRepository;
      aiAdapter?: TextbookAiAdapter;
      aiGateway?: CentralAiGatewayService;
      governanceRepo?: TextbookGovernanceRepositoryContract;
      illustrationService?: TextbookIllustrationService;
      observability?: TextbookObservabilityTracker;
    } = {}
  ) {
    this.observability = options.observability || new TextbookObservabilityTracker({ pool });
    this.storage = options.storage || createTextbookStorageProvider(process.env, {
      onAudit: event => {
        this.observability.record({
          eventCategory: 'storage',
          eventName: `storage_${event.operation}`,
          status: event.outcome === 'success' ? 'succeeded' : 'failed',
          correlationId: event.correlationId || null,
          metadata: {
            provider: event.storageProvider,
            storageBucket: event.storageBucket,
            storageKey: event.storageKey,
            bytesSize: event.bytesSize,
            checksumSha256: event.checksumSha256,
            errorCode: event.errorCode
          }
        });
      }
    });

    const curriculumPort: CurriculumRetrievalPort = options.curriculumPort
      || new CurriculumRetrievalAdapter(options.curriculumRepo || new CentralCurriculumRepository(pool));
    const aiAdapter = options.aiAdapter || new GeminiTextbookOperationalAdapter({ gateway: options.aiGateway });

    this.repository = new CentralTextbookRepository(pool);
    this.governance = options.governanceRepo || new TextbookGovernanceRepository(pool);
    this.illustrations = options.illustrationService || new TextbookIllustrationService();
    this.coverage = new CentralTextbookCoverageService(pool, curriculumPort);
    this.editorial = new CentralTextbookEditorialService(
      pool,
      this.repository,
      this.coverage,
      curriculumPort,
      this.governance,
      { observability: this.observability }
    );
    this.publishing = new CentralTextbookPublishingService(
      pool,
      this.repository,
      this.coverage,
      { observability: this.observability }
    );
    this.generation = new CentralTextbookGenerationService(
      pool,
      curriculumPort,
      this.repository,
      this.coverage,
      aiAdapter,
      this.governance,
      { observability: this.observability }
    );
    this.worker = new TextbookGenerationJobWorker(
      this.repository,
      this.generation,
      { observability: this.observability }
    );
  }

  listTextbooks(
    principal: VerifiedTenantPrincipal,
    params?: CentralTextbookFilterParams
  ): Promise<PaginatedResult<CentralTextbookSummary>> {
    return this.repository.listTextbooks(principal, params);
  }

  getTextbook(principal: VerifiedTenantPrincipal, textbookId: string): Promise<CentralTextbookDetail | undefined> {
    return this.repository.getTextbookById(principal, textbookId);
  }

  getCoverageManifest(
    principal: VerifiedTenantPrincipal,
    textbookId: string
  ): Promise<CentralTextbookCoverageManifest | undefined> {
    return this.repository.getCoverageManifest(principal, textbookId);
  }

  listVersions(
    principal: VerifiedTenantPrincipal,
    textbookId: string
  ): Promise<CentralTextbookVersionRecord[]> {
    return this.repository.listVersions(principal, textbookId);
  }

  async uploadPrivateMedia(
    actor: VerifiedTenantPrincipal,
    input: {
      textbookId: string;
      chapterId?: string;
      sectionId?: string;
      assetType: CentralTextbookMediaAsset['assetType'];
      title: string;
      altText?: string;
      mimeType: string;
      fileName: string;
      content: Buffer;
      accessScope?: 'editorial_only' | 'entitled_private';
      editionVersion?: string;
      immutable?: boolean;
    }
  ): Promise<CentralTextbookMediaAsset> {
    if (actor.role !== 'super_admin') {
      throw new CentralTextbookError('FORBIDDEN', 'Only central editorial administrators may upload textbook media.');
    }
    const book = await this.repository.getTextbookById(actor, input.textbookId);
    if (!book) {
      throw new CentralTextbookError('NOT_FOUND', `Textbook ${input.textbookId} not found.`);
    }
    const isImmutable = Boolean(input.immutable || book.publicationStatus === 'published');
    const stored = await this.storage.writeMedia(input.textbookId, input.fileName, input.content, {
      contentType: input.mimeType,
      editionVersion: input.editionVersion || (isImmutable ? book.currentVersion : undefined),
      immutable: isImmutable
    });

    let recorded: CentralTextbookMediaAsset;
    try {
      recorded = await this.repository.recordMediaAsset(actor, {
        textbookId: input.textbookId,
        chapterId: input.chapterId,
        sectionId: input.sectionId,
        assetType: input.assetType,
        title: input.title,
        altText: input.altText,
        mimeType: input.mimeType,
        storageProvider: stored.storageProvider,
        storageBucket: stored.storageBucket || null,
        storageKey: stored.storageKey,
        editionVersion: stored.editionVersion || null,
        immutableLocked: Boolean(stored.immutableLocked),
        uploadStatus: 'verified',
        checksumSha256: stored.checksumSha256,
        bytesSize: stored.bytesSize,
        accessScope: input.accessScope || 'entitled_private'
      });
    } catch (dbErr) {
      // Compensating cleanup: remove orphaned storage object if metadata persistence failed
      await this.storage
        .deleteMedia(stored.storageKey, {
          allowImmutableOverride: true,
          actor: actor.email || actor.userId || 'editorial_admin'
        })
        .catch(() => {});
      await this.repository
        .recordStorageAuditLog(actor, {
          textbookId: input.textbookId,
          operation: 'write',
          storageProvider: stored.storageProvider,
          storageBucket: stored.storageBucket,
          storageKey: stored.storageKey,
          checksumSha256: stored.checksumSha256,
          bytesSize: stored.bytesSize,
          outcome: 'failure',
          errorCode: 'MEDIA_METADATA_PERSISTENCE_FAILED_ORPHAN_CLEANED'
        })
        .catch(() => {});
      throw dbErr;
    }

    await this.repository.recordStorageAuditLog(actor, {
      textbookId: input.textbookId,
      mediaAssetId: recorded.id,
      operation: 'write',
      storageProvider: stored.storageProvider,
      storageBucket: stored.storageBucket,
      storageKey: stored.storageKey,
      checksumSha256: stored.checksumSha256,
      bytesSize: stored.bytesSize,
      outcome: 'success'
    });

    return recorded;
  }

  async renderAndVerifyIllustration(
    actor: VerifiedTenantPrincipal,
    textbookId: string,
    illustrationId: string
  ): Promise<{
    illustration: GovernedIllustrationMetadata;
    mediaAsset: CentralTextbookMediaAsset;
  }> {
    if (actor.role !== 'super_admin') {
      throw new CentralTextbookError('FORBIDDEN', 'Only Super Admin operators may render and verify textbook illustrations.');
    }
    const book = await this.repository.getTextbookById(actor, textbookId);
    if (!book) {
      throw new CentralTextbookError('NOT_FOUND', `Textbook ${textbookId} not found.`);
    }
    const illustrations = await this.governance.getIllustrationsForTextbook(actor, textbookId);
    const target = illustrations.find(i => i.id === illustrationId);
    if (!target) {
      throw new CentralTextbookError('NOT_FOUND', `Illustration ${illustrationId} not found on textbook ${textbookId}.`);
    }

    const section = book.chapters
      .flatMap(ch => ch.sections)
      .find(sec => sec.id === target.sectionId);
    const resolvedCtx = await this.governance.getLatestResolvedContextForTextbook(actor, textbookId);
    const styleGuidelines =
      resolvedCtx?.resolvedPolicy.illustrationRules.styleGuidelines ||
      'Clean, high-contrast educational textbook diagram with clear labels matching lesson text.';

    const outcome = await this.illustrations.renderAndVerifyIllustration({
      illustration: target,
      subjectName: book.subjectName,
      targetClassGrade: book.classGradeName,
      styleGuidelines,
      lessonExcerpt: section?.contentMarkdown || target.verbalExplanation
    });

    const imageBuffer = Buffer.from(outcome.rendered.base64Data, 'base64');
    const ext = outcome.rendered.mimeType.includes('jpeg') ? 'jpg' : 'png';
    const mediaAsset = await this.uploadPrivateMedia(actor, {
      textbookId,
      chapterId: target.chapterId || undefined,
      sectionId: target.sectionId || undefined,
      assetType: 'illustration',
      title: target.illustrationTitle,
      altText: target.accessibilityDescription || target.caption,
      mimeType: outcome.rendered.mimeType,
      fileName: `illustration-${illustrationId}.${ext}`,
      content: imageBuffer,
      accessScope: 'entitled_private'
    });

    const updatedIllustration = await this.governance.updateIllustrationVerification(actor, illustrationId, {
      mediaAssetId: mediaAsset.id,
      imageModel: outcome.rendered.imageModel,
      validationStatus: outcome.finalStatus,
      lessonConsistencyVerified: outcome.finalStatus === 'verified',
      visualVerificationReport: {
        checkedAt: new Date().toISOString(),
        method: 'combined',
        passed: outcome.finalStatus === 'verified',
        contradictions: [
          ...(outcome.verification.contradictions || []),
          ...(outcome.deterministicCheck.contradictions || [])
        ],
        missingLabels: [
          ...(outcome.verification.missingLabels || []),
          ...(outcome.deterministicCheck.missingLabels || [])
        ],
        unmatchedComponents: outcome.deterministicCheck.unmatchedComponents || [],
        notes: outcome.verification.summary || outcome.deterministicCheck.notes
      }
    });

    return { illustration: updatedIllustration, mediaAsset };
  }

  async readEntitledMedia(
    principal: VerifiedTenantPrincipal,
    textbookId: string,
    assetId: string
  ): Promise<{ asset: CentralTextbookMediaAsset; buffer: Buffer }> {
    const asset = await this.repository.getMediaAsset(principal, textbookId, assetId);
    if (!asset) {
      throw new CentralTextbookError('NOT_FOUND', `Entitled media asset ${assetId} not found.`);
    }
    const buffer = await this.storage.readMedia(asset.storageKey, asset.checksumSha256);
    if (principal.role === 'super_admin') {
      await this.repository.recordStorageAuditLog(principal, {
        textbookId,
        mediaAssetId: asset.id,
        operation: 'read',
        storageProvider: asset.storageProvider,
        storageBucket: asset.storageBucket || null,
        storageKey: asset.storageKey,
        checksumSha256: asset.checksumSha256,
        bytesSize: buffer.byteLength,
        outcome: 'success'
      });
    }
    return { asset, buffer };
  }

  async getEntitledMediaSignedUrl(
    principal: VerifiedTenantPrincipal,
    textbookId: string,
    assetId: string,
    expiresInSeconds = 300
  ): Promise<{ asset: CentralTextbookMediaAsset; signedUrl: string; expiresAt: string } | null> {
    if (!this.storage.getSignedReadUrl) return null;
    const asset = await this.repository.getMediaAsset(principal, textbookId, assetId);
    if (!asset) {
      throw new CentralTextbookError('NOT_FOUND', `Entitled media asset ${assetId} not found.`);
    }
    const signed = await this.storage.getSignedReadUrl(asset.storageKey, expiresInSeconds);
    return { asset, signedUrl: signed.url, expiresAt: signed.expiresAt };
  }

  listGenerationJobs(
    actor: VerifiedTenantPrincipal,
    filter?: { status?: CentralTextbookGenerationJob['status']; textbookId?: string }
  ): Promise<CentralTextbookGenerationJob[]> {
    return this.repository.listGenerationJobs(actor, filter);
  }

  async getOperationalSummary(actor: VerifiedTenantPrincipal): Promise<{
    queue: Awaited<ReturnType<CentralTextbookRepository['getOperationalQueueSnapshot']>>;
    metrics: ReturnType<TextbookObservabilityTracker['getSnapshot']>;
    worker: { workerId: string; running: boolean; activeJobCount: number };
    storageProvider: string;
  }> {
    if (actor.role !== 'super_admin') {
      throw new CentralTextbookError('FORBIDDEN', 'Only Super Admin operators may inspect textbook operational metrics.');
    }
    const queue = await this.repository.getOperationalQueueSnapshot(actor);
    return {
      queue,
      metrics: this.observability.getSnapshot(),
      worker: {
        workerId: this.worker.workerId,
        running: this.worker.isRunning(),
        activeJobCount: this.worker.getActiveJobCount()
      },
      storageProvider: this.storage.providerName
    };
  }
}
