import type { DatabasePool } from '../db/postgres';
import { withControlPlaneTransaction, type VerifiedTenantPrincipal } from '../db/tenantContext';
import type { CurriculumRetrievalPort } from '../curriculum/centralCurriculumAdapters';
import { CurriculumRetrievalAdapter } from '../curriculum/centralCurriculumAdapters';
import { CentralCurriculumRepository } from '../curriculum/centralCurriculumRepository';
import { CentralTextbookError, CentralTextbookRepository } from './centralTextbookRepository';
import { CentralTextbookCoverageService } from './centralTextbookCoverageService';
import { TextbookContentValidationAdapter } from './textbookValidationAdapter';
import { TextbookQualityAssuranceEngine } from './textbookQualityAssuranceEngine';
import type { TextbookGovernanceRepositoryContract } from './textbookGovernanceRepository';
import { TextbookObservabilityTracker } from './textbookObservability';
import type { IndependentTextbookQaReport } from '../../packages/shared-types/src/textbookGovernance';
import type {
  CentralTextbookDetail,
  CentralTextbookValidationReport,
  TextbookSectionReviewStatus
} from './centralTextbookTypes';

export class CentralTextbookEditorialService {
  private readonly validator = new TextbookContentValidationAdapter();
  private readonly qaEngine = new TextbookQualityAssuranceEngine();
  private readonly curriculumPort: CurriculumRetrievalPort;
  private readonly observability: TextbookObservabilityTracker;

  constructor(
    private readonly pool: DatabasePool,
    private readonly repo: CentralTextbookRepository = new CentralTextbookRepository(pool),
    private readonly coverageService: CentralTextbookCoverageService = new CentralTextbookCoverageService(pool),
    curriculumPort?: CurriculumRetrievalPort,
    private readonly governanceRepo?: TextbookGovernanceRepositoryContract,
    options?: { observability?: TextbookObservabilityTracker }
  ) {
    this.curriculumPort = curriculumPort || new CurriculumRetrievalAdapter(new CentralCurriculumRepository(pool));
    this.observability = options?.observability || new TextbookObservabilityTracker({ pool });
  }

  private assertEditorialAdmin(actor: VerifiedTenantPrincipal): void {
    if (actor.role !== 'super_admin') {
      throw new CentralTextbookError('FORBIDDEN', 'Only central editorial administrators may execute textbook review or approval workflows.');
    }
  }

  async validateTextbook(
    actor: VerifiedTenantPrincipal,
    textbookId: string,
    options: { evaluationMode?: 'chapter' | 'whole_textbook'; targetChapterId?: string } = {}
  ): Promise<CentralTextbookValidationReport & { qaReport?: IndependentTextbookQaReport }> {
    this.assertEditorialAdmin(actor);
    const book = await this.repo.getTextbookById(actor, textbookId);
    if (!book) {
      throw new CentralTextbookError('NOT_FOUND', `Textbook ${textbookId} not found.`);
    }

    let requiredTopics: Parameters<typeof this.qaEngine.evaluate>[0]['requiredTopics'] = [];
    try {
      const curriculumData = await this.curriculumPort.getSubjectForApprovedPublishedCurriculum(
        actor,
        book.subjectId,
        { versionId: book.curriculumVersionId, classGrade: book.classGradeName }
      );
      requiredTopics = curriculumData.topicsForGrade;
    } catch (err) {
      const safeMsg = err instanceof Error ? err.message : String(err);
      this.observability.record(
        {
          eventCategory: 'qa',
          eventName: 'editorial_validation_curriculum_retrieval_failed',
          status: 'failed',
          textbookId: book.id,
          chapterId: options.targetChapterId || null,
          metadata: { errorMessage: safeMsg }
        },
        actor
      );
      throw new CentralTextbookError(
        'GENERATION_FAILED',
        `Cannot validate textbook ${book.id} because authoritative curriculum topics could not be retrieved: ${safeMsg}`
      );
    }

    const evaluationMode = options.evaluationMode || (options.targetChapterId ? 'chapter' : 'whole_textbook');

    if (this.governanceRepo) {
      const resolvedCtx = await this.governanceRepo.getLatestResolvedContextForTextbook(actor, book.id);
      const illustrations = await this.governanceRepo.getIllustrationsForTextbook(actor, book.id);
      const targetChapter = options.targetChapterId
        ? book.chapters.find(c => c.id === options.targetChapterId)
        : undefined;
      const scopedTopics =
        evaluationMode === 'chapter' && targetChapter && targetChapter.topicIds.length > 0
          ? requiredTopics.filter(t => targetChapter.topicIds.includes(t.id))
          : requiredTopics;

      const qaReport = this.qaEngine.evaluate({
        textbook: book,
        requiredTopics: scopedTopics,
        allCurriculumTopics: requiredTopics,
        evaluationMode,
        targetChapterId: options.targetChapterId,
        resolvedPolicy: resolvedCtx?.resolvedPolicy || null,
        governedIllustrations: illustrations,
        validatedBy: actor.email || actor.userId || 'independent_textbook_qa_engine'
      });
      const saved = await this.governanceRepo.saveIndependentQaReport(actor, qaReport, resolvedCtx?.id || null);

      this.observability.record(
        {
          eventCategory: 'qa',
          eventName: `${evaluationMode}_qa_validated`,
          status: saved.overallPassed ? 'succeeded' : 'failed',
          textbookId: book.id,
          chapterId: options.targetChapterId || null,
          metadata: {
            evaluationMode,
            weightedScore: saved.weightedScore,
            qaDecision: saved.qaDecision,
            criticalFailureCount: saved.criticalFailures.length
          }
        },
        actor
      );

      return {
        id: saved.id || `qa-${Date.now()}`,
        textbookId: saved.textbookId,
        curriculumVersionId: saved.curriculumVersionId,
        overallPassed: saved.overallPassed,
        readinessScore: Math.round(saved.weightedScore),
        weightedScore: saved.weightedScore,
        qaDecision: saved.qaDecision,
        dimensionScores: saved.dimensionScores,
        criticalFailures: saved.criticalFailures,
        curriculumCoverage: saved.curriculumCoverage,
        requiresHumanApproval: true,
        findings: saved.findings as unknown as CentralTextbookValidationReport['findings'],
        summary: {
          evaluationMode,
          targetChapterId: options.targetChapterId || null,
          qaDecision: saved.qaDecision,
          weightedScore: saved.weightedScore,
          criticalFailureCount: saved.criticalFailures.length,
          requiresHumanApproval: true
        },
        validatedBy: saved.validatedBy,
        validatedAt: saved.validatedAt,
        qaReport: saved
      };
    }

    const evaluation = this.validator.validate(book, requiredTopics);
    return this.repo.saveValidationReport(actor, {
      textbookId: book.id,
      curriculumVersionId: book.curriculumVersionId,
      overallPassed: evaluation.overallPassed,
      readinessScore: evaluation.readinessScore,
      findings: evaluation.findings,
      summary: evaluation.summary
    });
  }

  async submitForReview(
    actor: VerifiedTenantPrincipal,
    textbookId: string,
    notes = ''
  ): Promise<CentralTextbookDetail> {
    this.assertEditorialAdmin(actor);
    const actorName = actor.email || actor.userId || 'editorial_admin';

    await withControlPlaneTransaction(this.pool, actor, async client => {
      const tbRes = await client.query(
        `SELECT publication_status, is_test_generation FROM production.central_textbooks WHERE id = $1 FOR UPDATE`,
        [textbookId]
      );
      if (tbRes.rowCount === 0) {
        throw new CentralTextbookError('NOT_FOUND', `Textbook ${textbookId} not found.`);
      }
      if (tbRes.rows[0].is_test_generation) {
        throw new CentralTextbookError('VALIDATION_ERROR', 'Controlled test-generation drafts cannot be submitted for publication review.');
      }
      const prevStatus = tbRes.rows[0].publication_status;
      if (prevStatus === 'published') {
        throw new CentralTextbookError('CONFLICT', `Textbook ${textbookId} is already published.`);
      }

      const chRes = await client.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM production.central_textbook_chapters WHERE textbook_id = $1`,
        [textbookId]
      );
      if (Number(chRes.rows[0]?.cnt || 0) === 0) {
        throw new CentralTextbookError('VALIDATION_ERROR', 'Cannot submit a textbook without chapters for editorial review.');
      }

      await client.query(
        `UPDATE production.central_textbooks
         SET publication_status = 'under_review',
             editorial_approval_status = 'in_review',
             updated_at = now()
         WHERE id = $1`,
        [textbookId]
      );
      await client.query(
        `INSERT INTO production.central_textbook_editorial_reviews
           (textbook_id, reviewer_id, reviewer_role, action, notes, previous_status, new_status)
         VALUES ($1, $2, $3, 'submitted_for_review', $4, $5, 'under_review')`,
        [textbookId, actorName, actor.role, notes || 'Submitted to central editorial review board.', prevStatus]
      );
    });

    await this.coverageService.recomputeAndPersistCoverage(actor, textbookId);
    const updated = await this.repo.getTextbookById(actor, textbookId);
    if (!updated) throw new CentralTextbookError('NOT_FOUND', `Textbook ${textbookId} not found.`);
    return updated;
  }

  async reviewSection(
    actor: VerifiedTenantPrincipal,
    input: { textbookId: string; chapterId: string; sectionId: string; reviewStatus: TextbookSectionReviewStatus; notes?: string }
  ): Promise<CentralTextbookDetail> {
    this.assertEditorialAdmin(actor);
    const actorName = actor.email || actor.userId || 'editorial_admin';

    await withControlPlaneTransaction(this.pool, actor, async client => {
      const existing = await client.query(
        `SELECT review_status FROM production.central_textbook_sections
         WHERE id = $1 AND textbook_id = $2 AND chapter_id = $3
         FOR UPDATE`,
        [input.sectionId, input.textbookId, input.chapterId]
      );
      if (existing.rowCount === 0) {
        throw new CentralTextbookError('NOT_FOUND', `Section ${input.sectionId} not found.`);
      }
      const prev = existing.rows[0].review_status;
      await client.query(
        `UPDATE production.central_textbook_sections
         SET review_status = $2,
             reviewer_id = $3,
             reviewer_notes = $4,
             reviewed_at = now(),
             updated_at = now()
         WHERE id = $1`,
        [input.sectionId, input.reviewStatus, actorName, input.notes || '']
      );
      const action = input.reviewStatus === 'approved'
        ? 'approved'
        : input.reviewStatus === 'rejected'
          ? 'rejected'
          : 'changes_requested';
      await client.query(
        `INSERT INTO production.central_textbook_editorial_reviews
           (textbook_id, chapter_id, section_id, reviewer_id, reviewer_role, action, notes, previous_status, new_status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          input.textbookId,
          input.chapterId,
          input.sectionId,
          actorName,
          actor.role,
          action,
          input.notes || `Section marked ${input.reviewStatus}`,
          prev,
          input.reviewStatus
        ]
      );
    });

    await this.coverageService.recomputeAndPersistCoverage(actor, input.textbookId);
    const updated = await this.repo.getTextbookById(actor, input.textbookId);
    if (!updated) throw new CentralTextbookError('NOT_FOUND', `Textbook ${input.textbookId} not found.`);
    return updated;
  }

  async approveTextbook(
    actor: VerifiedTenantPrincipal,
    textbookId: string,
    notes = ''
  ): Promise<CentralTextbookDetail> {
    this.assertEditorialAdmin(actor);
    const actorName = actor.email || actor.userId || 'editorial_admin';
    const startedAt = Date.now();
    let reviewDurationMs = 0;

    await withControlPlaneTransaction(this.pool, actor, async client => {
      const tbRes = await client.query(
        `SELECT publication_status, is_test_generation, provenance_kind, validation_passed, latest_qa_decision, created_at
         FROM production.central_textbooks WHERE id = $1 FOR UPDATE`,
        [textbookId]
      );
      if (tbRes.rowCount === 0) {
        throw new CentralTextbookError('NOT_FOUND', `Textbook ${textbookId} not found.`);
      }
      const tbRow = tbRes.rows[0];
      if (tbRow.created_at) {
        const createdMs = new Date(tbRow.created_at).getTime();
        if (Number.isFinite(createdMs)) {
          reviewDurationMs = Math.max(0, Date.now() - createdMs);
        }
      }

      if (tbRow.is_test_generation) {
        throw new CentralTextbookError('VALIDATION_ERROR', 'Controlled test-generation drafts cannot be approved for publication.');
      }
      if (
        tbRow.latest_qa_decision &&
        (tbRow.latest_qa_decision === 'reject' || tbRow.latest_qa_decision === 'correction_required')
      ) {
        throw new CentralTextbookError(
          'VALIDATION_ERROR',
          `Textbook failed independent QA (${tbRow.latest_qa_decision}). Remediate flagged issues and re-validate before human approval.`
        );
      }

      if (this.governanceRepo) {
        const badIlls = await client.query<{ cnt: string }>(
          `SELECT count(*)::text AS cnt FROM central_textbooks.textbook_illustrations
           WHERE textbook_id = $1 AND validation_status IN ('contradiction_detected', 'rejected')`,
          [textbookId]
        );
        if (Number(badIlls.rows[0]?.cnt || 0) > 0) {
          throw new CentralTextbookError(
            'VALIDATION_ERROR',
            'Resolve all illustration visual-verbal contradictions before granting editorial approval.'
          );
        }
      }

      const secStats = await client.query<{
        total: string;
        rejected: string;
        chapters_with_sections?: string;
      }>(
        `SELECT count(*)::text AS total,
                count(*) FILTER (WHERE review_status = 'rejected')::text AS rejected,
                count(DISTINCT chapter_id)::text AS chapters_with_sections
         FROM production.central_textbook_sections
         WHERE textbook_id = $1`,
        [textbookId]
      );
      if (Number(secStats.rows[0]?.total || 0) === 0) {
        throw new CentralTextbookError('VALIDATION_ERROR', 'Cannot approve a textbook that has zero authored/generated sections.');
      }
      if (Number(secStats.rows[0]?.rejected || 0) > 0) {
        throw new CentralTextbookError('VALIDATION_ERROR', 'Resolve all rejected sections before granting editorial approval.');
      }

      const chCountRes = await client.query<{ total_chapters: string }>(
        `SELECT count(*)::text AS total_chapters FROM production.central_textbook_chapters WHERE textbook_id = $1`,
        [textbookId]
      );
      const totalChapters = Number(chCountRes.rows[0]?.total_chapters || 0);
      const chaptersWithSections = Number(secStats.rows[0]?.chapters_with_sections || 0);
      if (totalChapters > 0 && chaptersWithSections > 0 && chaptersWithSections < totalChapters) {
        throw new CentralTextbookError(
          'VALIDATION_ERROR',
          `Cannot approve textbook: ${totalChapters - chaptersWithSections} chapter(s) still have zero authored sections.`
        );
      }

      await client.query(
        `UPDATE production.central_textbook_sections
         SET review_status = 'approved',
             reviewer_id = COALESCE(reviewer_id, $2),
             reviewed_at = COALESCE(reviewed_at, now()),
             updated_at = now()
         WHERE textbook_id = $1 AND review_status = 'pending'`,
        [textbookId, actorName]
      );
      await client.query(
        `UPDATE production.central_textbook_chapters
         SET status = 'approved', updated_at = now()
         WHERE textbook_id = $1 AND status <> 'published'`,
        [textbookId]
      );
      await client.query(
        `UPDATE production.central_textbooks
         SET editorial_approval_status = 'approved',
             publication_status = CASE WHEN publication_status = 'published' THEN 'published' ELSE 'approved' END,
             approved_by = $2,
             approved_at = now(),
             curriculum_change_review_required = false,
             updated_at = now()
         WHERE id = $1`,
        [textbookId, actorName]
      );
      await client.query(
        `INSERT INTO production.central_textbook_editorial_reviews
           (textbook_id, reviewer_id, reviewer_role, action, notes, previous_status, new_status)
         VALUES ($1, $2, $3, 'approved', $4, $5, 'approved')`,
        [textbookId, actorName, actor.role, notes || 'Editorial approval granted.', tbRow.publication_status]
      );
    });

    await this.coverageService.recomputeAndPersistCoverage(actor, textbookId);
    const updated = await this.repo.getTextbookById(actor, textbookId);
    if (!updated) throw new CentralTextbookError('NOT_FOUND', `Textbook ${textbookId} not found.`);

    this.observability.record(
      {
        eventCategory: 'editorial',
        eventName: 'textbook_approved',
        status: 'succeeded',
        textbookId,
        durationMs: reviewDurationMs || Date.now() - startedAt,
        metadata: { approvedBy: actorName }
      },
      actor
    );
    return updated;
  }

  async rejectTextbook(
    actor: VerifiedTenantPrincipal,
    textbookId: string,
    reason: string,
    requestChangesOnly = false
  ): Promise<CentralTextbookDetail> {
    this.assertEditorialAdmin(actor);
    const actorName = actor.email || actor.userId || 'editorial_admin';

    await withControlPlaneTransaction(this.pool, actor, async client => {
      const tbRes = await client.query(
        `SELECT publication_status FROM production.central_textbooks WHERE id = $1 FOR UPDATE`,
        [textbookId]
      );
      if (tbRes.rowCount === 0) {
        throw new CentralTextbookError('NOT_FOUND', `Textbook ${textbookId} not found.`);
      }
      if (tbRes.rows[0].publication_status === 'published') {
        throw new CentralTextbookError('CONFLICT', 'Published editions cannot be rejected in place; create a new revision or supersede.');
      }

      const newApprovalStatus = requestChangesOnly ? 'changes_requested' : 'rejected';
      const newPublicationStatus = requestChangesOnly ? 'draft' : 'rejected';
      await client.query(
        `UPDATE production.central_textbooks
         SET publication_status = $3,
             editorial_approval_status = $2,
             approved_by = NULL,
             approved_at = NULL,
             updated_at = now()
         WHERE id = $1`,
        [textbookId, newApprovalStatus, newPublicationStatus]
      );
      await client.query(
        `INSERT INTO production.central_textbook_editorial_reviews
           (textbook_id, reviewer_id, reviewer_role, action, notes, previous_status, new_status)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          textbookId,
          actorName,
          actor.role,
          requestChangesOnly ? 'changes_requested' : 'rejected',
          reason || 'Returned to draft for revision.',
          tbRes.rows[0].publication_status,
          newPublicationStatus
        ]
      );
    });

    this.observability.record(
      {
        eventCategory: 'editorial',
        eventName: 'textbook_rejected',
        status: 'failed',
        textbookId,
        metadata: { requestChangesOnly, reason }
      },
      actor
    );

    const updated = await this.repo.getTextbookById(actor, textbookId);
    if (!updated) throw new CentralTextbookError('NOT_FOUND', `Textbook ${textbookId} not found.`);
    return updated;
  }
}
