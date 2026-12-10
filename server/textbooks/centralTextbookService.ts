import type { GovernedIllustrationMetadata } from '../../packages/shared-types/src/textbookGovernance';
import type { DatabasePool } from '../db/postgres';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import {
  CurriculumRetrievalAdapter,
  type CurriculumRetrievalPort
} from '../curriculum/centralCurriculumAdapters';
import { CentralCurriculumRepository } from '../curriculum/centralCurriculumRepository';
import type { PaginatedResult } from '../curriculum/centralCurriculumTypes';
import { CentralTextbookCoverageService } from './centralTextbookCoverageService';
import { CentralTextbookEditorialService } from './centralTextbookEditorialService';
import { CentralTextbookGenerationService, type TextbookAiAdapter } from './centralTextbookGenerationService';
import { CentralTextbookPublishingService } from './centralTextbookPublishingService';
import { CentralTextbookError, CentralTextbookRepository } from './centralTextbookRepository';
import { CentralTextbookStorageProvider, defaultTextbookStorageProvider } from './centralTextbookStorage';
import {
  TextbookGovernanceRepository,
  type TextbookGovernanceRepositoryContract
} from './textbookGovernanceRepository';
import { TextbookIllustrationService } from './textbookIllustrationService';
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
  readonly storage: CentralTextbookStorageProvider;

  constructor(
    pool: DatabasePool,
    options: {
      storage?: CentralTextbookStorageProvider;
      curriculumPort?: CurriculumRetrievalPort;
      curriculumRepo?: CentralCurriculumRepository;
      aiAdapter?: TextbookAiAdapter;
      governanceRepo?: TextbookGovernanceRepositoryContract;
      illustrationService?: TextbookIllustrationService;
    } = {}
  ) {
    this.storage = options.storage || defaultTextbookStorageProvider;
    const curriculumPort: CurriculumRetrievalPort = options.curriculumPort
      || new CurriculumRetrievalAdapter(options.curriculumRepo || new CentralCurriculumRepository(pool));
    this.repository = new CentralTextbookRepository(pool);
    this.governance = options.governanceRepo || new TextbookGovernanceRepository(pool);
    this.illustrations = options.illustrationService || new TextbookIllustrationService();
    this.coverage = new CentralTextbookCoverageService(pool, curriculumPort);
    this.editorial = new CentralTextbookEditorialService(
      pool,
      this.repository,
      this.coverage,
      curriculumPort,
      this.governance
    );
    this.publishing = new CentralTextbookPublishingService(pool, this.repository, this.coverage);
    this.generation = new CentralTextbookGenerationService(
      pool,
      curriculumPort,
      this.repository,
      this.coverage,
      options.aiAdapter,
      this.governance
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
    }
  ): Promise<CentralTextbookMediaAsset> {
    if (actor.role !== 'super_admin') {
      throw new CentralTextbookError('FORBIDDEN', 'Only central editorial administrators may upload textbook media.');
    }
    const book = await this.repository.getTextbookById(actor, input.textbookId);
    if (!book) {
      throw new CentralTextbookError('NOT_FOUND', `Textbook ${input.textbookId} not found.`);
    }
    const stored = await this.storage.writeMedia(input.textbookId, input.fileName, input.content);
    return this.repository.recordMediaAsset(actor, {
      textbookId: input.textbookId,
      chapterId: input.chapterId,
      sectionId: input.sectionId,
      assetType: input.assetType,
      title: input.title,
      altText: input.altText,
      mimeType: input.mimeType,
      storageProvider: stored.storageProvider,
      storageKey: stored.storageKey,
      checksumSha256: stored.checksumSha256,
      bytesSize: stored.bytesSize,
      accessScope: input.accessScope || 'entitled_private'
    });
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
    return { asset, buffer };
  }

  listGenerationJobs(
    actor: VerifiedTenantPrincipal,
    filter?: { status?: CentralTextbookGenerationJob['status']; textbookId?: string }
  ): Promise<CentralTextbookGenerationJob[]> {
    return this.repository.listGenerationJobs(actor, filter);
  }
}
