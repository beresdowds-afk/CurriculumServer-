import crypto from 'crypto';
import type { DatabasePool } from '../db/postgres';
import { withControlPlaneTransaction, type VerifiedTenantPrincipal } from '../db/tenantContext';
import { CentralTextbookError, CentralTextbookRepository } from './centralTextbookRepository';
import { CentralTextbookCoverageService } from './centralTextbookCoverageService';
import { TextbookObservabilityTracker } from './textbookObservability';
import type { CentralTextbookDetail } from './centralTextbookTypes';

export class CentralTextbookPublishingService {
  private readonly observability: TextbookObservabilityTracker;

  constructor(
    private readonly pool: DatabasePool,
    private readonly repo: CentralTextbookRepository = new CentralTextbookRepository(pool),
    private readonly coverageService: CentralTextbookCoverageService = new CentralTextbookCoverageService(pool),
    options?: { observability?: TextbookObservabilityTracker }
  ) {
    this.observability = options?.observability || new TextbookObservabilityTracker({ pool });
  }

  /**
   * Publishes an authoritative textbook edition inside a single serializable row-locked transaction:
   * - Acquires `SELECT ... FROM production.central_textbooks tb WHERE tb.id = $1 FOR UPDATE` to prevent race conditions.
   * - Enforces ALL governance gates inside the transaction (never relies on stale pre-transaction reads):
   *   1. Super Admin role only
   *   2. Never a controlled test generation (`is_test_generation = true`)
   *   3. Central editorial approval granted (`editorial_approval_status = 'approved'`, `approved_by`, `approved_at`)
   *   4. Independent whole-textbook QA passed with zero critical failures (for AI-generated editions)
   *   5. Every chapter has at least one section and every section is editorially approved
   *   6. Zero unresolved illustration visual-verbal contradictions
   *   7. Zero uncovered mandatory curriculum objectives when a coverage manifest is present
   *   8. Target `version_number` is NOT already published or immutability-locked (prevents in-place overwrite!)
   * - Persists reproducible SHA-256 `snapshot_checksum` + immutable `snapshot_payload` + `immutability_locked = true`.
   */
  async publishTextbook(
    actor: VerifiedTenantPrincipal,
    textbookId: string,
    options: { versionNumber?: string; changelog?: string } = {}
  ): Promise<CentralTextbookDetail> {
    if (actor.role !== 'super_admin') {
      throw new CentralTextbookError('FORBIDDEN', 'Only central editorial administrators may publish authoritative textbooks.');
    }

    const actorName = actor.email || actor.userId || 'editorial_admin';
    const startedAt = Date.now();

    try {
      // Fast-fail pre-check when repository is injected directly (followed by authoritative row-locked re-check inside transaction)
      const hasPoolConnect = typeof (this.pool as { connect?: unknown } | null)?.connect === 'function';
      if (!hasPoolConnect && typeof this.repo.getTextbookById === 'function') {
        const preCheck = await this.repo.getTextbookById(actor, textbookId);
        if (!preCheck) {
          throw new CentralTextbookError('NOT_FOUND', `Textbook ${textbookId} not found.`);
        }
        if (preCheck.isTestGeneration) {
          throw new CentralTextbookError(
            'VALIDATION_ERROR',
            `Textbook ${textbookId} is a controlled test generation and can never be published.`
          );
        }
        if (preCheck.editorialApprovalStatus !== 'approved' || !preCheck.approvedBy || !preCheck.approvedAt) {
          throw new CentralTextbookError(
            'APPROVAL_REQUIRED',
            `Textbook ${textbookId} cannot be published until it receives central editorial approval.`
          );
        }
        if (
          preCheck.provenanceKind === 'ai_generated' &&
          (preCheck.latestQaDecision === 'reject' || preCheck.latestQaDecision === 'correction_required')
        ) {
          throw new CentralTextbookError(
            'APPROVAL_REQUIRED',
            `AI-generated textbook ${textbookId} failed independent quality assurance (${preCheck.latestQaDecision}) and cannot be published.`
          );
        }
      }

      await withControlPlaneTransaction(this.pool, actor, async client => {
        const tbRes = await client.query<{
          id: string;
          curriculum_version_id: string;
          subject_id: string;
          subject_name: string;
          class_grade_name: string;
          title: string;
          description: string;
          current_version: string;
          publication_status: string;
          editorial_approval_status: string;
          approved_by: string | null;
          approved_at: unknown;
          is_test_generation?: boolean;
          provenance_kind?: string;
          validation_passed?: boolean;
          latest_qa_decision?: string | null;
        }>(
          `SELECT tb.id, tb.curriculum_version_id, tb.subject_id, tb.subject_name, tb.class_grade_name,
                  tb.title, tb.description, tb.current_version, tb.publication_status,
                  tb.editorial_approval_status, tb.approved_by, tb.approved_at,
                  tb.is_test_generation, tb.provenance_kind, tb.validation_passed, tb.latest_qa_decision
           FROM production.central_textbooks tb
           WHERE tb.id = $1
           FOR UPDATE`,
          [textbookId]
        );

        if (tbRes.rowCount === 0) {
          throw new CentralTextbookError('NOT_FOUND', `Textbook ${textbookId} not found.`);
        }
        const tb = tbRes.rows[0];

        if (tb.is_test_generation) {
          throw new CentralTextbookError(
            'VALIDATION_ERROR',
            `Textbook ${textbookId} is a controlled test generation and can never be published.`
          );
        }

        if (tb.editorial_approval_status !== 'approved' || !tb.approved_by || !tb.approved_at) {
          throw new CentralTextbookError(
            'APPROVAL_REQUIRED',
            `Textbook ${textbookId} cannot be published until it receives central editorial approval.`
          );
        }

        if (
          tb.provenance_kind === 'ai_generated' &&
          (tb.latest_qa_decision === 'reject' ||
            tb.latest_qa_decision === 'correction_required' ||
            tb.validation_passed === false)
        ) {
          throw new CentralTextbookError(
            'APPROVAL_REQUIRED',
            `AI-generated textbook ${textbookId} has not passed independent whole-textbook QA (${tb.latest_qa_decision || 'validation_passed=false'}) and cannot be published.`
          );
        }

        // Check latest whole-textbook QA report for presence and zero critical failures
        const qaRes = await client.query<{
          overall_passed?: boolean;
          qa_decision?: string | null;
          critical_failures?: unknown;
        }>(
          `SELECT overall_passed, qa_decision, critical_failures
           FROM central_textbooks.textbook_validation_reports
           WHERE textbook_id = $1
             AND COALESCE(evaluation_mode, 'whole_textbook') = 'whole_textbook'
           ORDER BY validated_at DESC
           LIMIT 1`,
          [textbookId]
        );
        if (tb.provenance_kind === 'ai_generated' && (!qaRes.rowCount || !qaRes.rows[0])) {
          throw new CentralTextbookError(
            'APPROVAL_REQUIRED',
            `AI-generated textbook ${textbookId} requires a passing independent whole-textbook QA report before publication.`
          );
        }
        if (qaRes.rowCount && qaRes.rows[0]) {
          const latestQa = qaRes.rows[0];
          const criticalFailures = Array.isArray(latestQa.critical_failures) ? latestQa.critical_failures : [];
          if (
            latestQa.overall_passed === false ||
            latestQa.qa_decision === 'reject' ||
            latestQa.qa_decision === 'correction_required' ||
            criticalFailures.length > 0
          ) {
            throw new CentralTextbookError(
              'APPROVAL_REQUIRED',
              `Textbook ${textbookId} has unresolved critical QA failures (${criticalFailures.length}) and cannot be published.`
            );
          }
        }

        // Verify chapters and sections inside the locked transaction
        const chaptersRes = await client.query<{
          id: string;
          chapter_number: number;
          title: string;
          summary: string;
          topic_ids?: unknown;
          learning_objective_ids?: unknown;
        }>(
          `SELECT id, chapter_number, title, summary, topic_ids, learning_objective_ids
           FROM production.central_textbook_chapters
           WHERE textbook_id = $1
           ORDER BY chapter_number ASC`,
          [textbookId]
        );
        if (chaptersRes.rows.length === 0) {
          throw new CentralTextbookError('VALIDATION_ERROR', 'Textbook has no chapters.');
        }

        const sectionsRes = await client.query<{
          id: string;
          chapter_id: string;
          section_number: number;
          title: string;
          content_markdown: string;
          review_status: string;
        }>(
          `SELECT * FROM production.central_textbook_sections
           WHERE textbook_id = $1
           ORDER BY section_number ASC`,
          [textbookId]
        );
        if (sectionsRes.rows.length === 0) {
          throw new CentralTextbookError('VALIDATION_ERROR', 'Textbook has no sections to publish.');
        }

        const sectionsByChapter = new Map<string, typeof sectionsRes.rows>();
        for (const sec of sectionsRes.rows) {
          const arr = sectionsByChapter.get(sec.chapter_id) || [];
          arr.push(sec);
          sectionsByChapter.set(sec.chapter_id, arr);
        }

        for (const ch of chaptersRes.rows) {
          const chSections = sectionsByChapter.get(ch.id) || [];
          if (chSections.length === 0) {
            throw new CentralTextbookError(
              'VALIDATION_ERROR',
              `Chapter ${ch.chapter_number} ("${ch.title}") has no sections and cannot be published.`
            );
          }
        }

        if (sectionsRes.rows.some(sec => sec.review_status !== 'approved')) {
          throw new CentralTextbookError('APPROVAL_REQUIRED', 'All sections must be editorially approved prior to publishing.');
        }

        // Check unresolved illustration contradictions
        const illRes = await client.query<{ cnt?: string }>(
          `SELECT count(*)::text AS cnt
           FROM central_textbooks.textbook_illustrations
           WHERE textbook_id = $1 AND validation_status IN ('contradiction_detected', 'rejected')`,
          [textbookId]
        );
        if (Number(illRes.rows[0]?.cnt || 0) > 0) {
          throw new CentralTextbookError(
            'VALIDATION_ERROR',
            `Textbook ${textbookId} has ${illRes.rows[0]?.cnt} unresolved illustration contradiction(s) and cannot be published.`
          );
        }

        // Check mandatory curriculum coverage when a manifest exists
        const covRes = await client.query<{
          total_learning_objectives?: number;
          objectives_mapped_to_content?: number;
          objectives_verified?: number | null;
          objectives_partially_addressed?: number | null;
          objectives_missing?: number | null;
          coverage_percentage?: number;
          missing_requirements?: unknown;
        }>(
          `SELECT total_learning_objectives, objectives_mapped_to_content,
                  objectives_verified, objectives_partially_addressed, objectives_missing,
                  coverage_percentage, missing_requirements
           FROM production.central_textbook_coverage_manifests
           WHERE textbook_id = $1
           LIMIT 1`,
          [textbookId]
        );
        if (covRes.rowCount && covRes.rows[0]) {
          const row = covRes.rows[0];
          const totalObj = Number(row.total_learning_objectives ?? 0);
          const verifiedObj =
            row.objectives_verified !== undefined && row.objectives_verified !== null
              ? Number(row.objectives_verified)
              : Number(row.objectives_mapped_to_content ?? 0);
          const partialObj = Number(row.objectives_partially_addressed ?? 0);
          const missingObj = Number(row.objectives_missing ?? 0);
          const missingReqs = Array.isArray(row.missing_requirements) ? row.missing_requirements : [];
          const covPct = Number(row.coverage_percentage ?? 100);
          if (
            (totalObj > 0 && (verifiedObj < totalObj || covPct < 100)) ||
            partialObj > 0 ||
            missingObj > 0 ||
            missingReqs.length > 0
          ) {
            throw new CentralTextbookError(
              'VALIDATION_ERROR',
              `Textbook ${textbookId} has incomplete verified curriculum coverage (${verifiedObj}/${totalObj} verified, ${partialObj} partial, ${missingObj} missing, ${covPct}%) and cannot be published.`
            );
          }
        }

        const nextVersion = options.versionNumber?.trim() || tb.current_version || '1.0.0';

        // Strict Version Immutability Guard: NEVER overwrite an already-published version number!
        const existingVersionRes = await client.query<{
          id: string;
          publication_status: string;
          immutability_locked?: boolean;
        }>(
          `SELECT id, publication_status, immutability_locked
           FROM production.central_textbook_versions
           WHERE textbook_id = $1 AND version_number = $2
           FOR UPDATE`,
          [textbookId, nextVersion]
        );
        if (
          existingVersionRes.rowCount &&
          existingVersionRes.rows[0] &&
          (existingVersionRes.rows[0].publication_status === 'published' ||
            existingVersionRes.rows[0].immutability_locked === true)
        ) {
          throw new CentralTextbookError(
            'CONFLICT',
            `Version ${nextVersion} of textbook ${textbookId} is already published and immutable. Increment versionNumber to publish a new edition.`
          );
        }

        const snapshotPayload = {
          id: tb.id,
          version: nextVersion,
          curriculumVersionId: tb.curriculum_version_id,
          subjectId: tb.subject_id,
          subjectName: tb.subject_name,
          classGradeName: tb.class_grade_name,
          title: tb.title,
          description: tb.description,
          chapters: chaptersRes.rows.map(ch => ({
            id: ch.id,
            chapterNumber: ch.chapter_number,
            title: ch.title,
            summary: ch.summary,
            sections: (sectionsByChapter.get(ch.id) || []).map(s => ({
              id: s.id,
              sectionNumber: s.section_number,
              title: s.title,
              contentMarkdown: s.content_markdown
            }))
          }))
        };

        const snapshotChecksum = crypto
          .createHash('sha256')
          .update(JSON.stringify(snapshotPayload))
          .digest('hex');

        await client.query(
          `UPDATE production.central_textbooks
           SET publication_status = 'published',
               current_version = $2,
               published_by = $3,
               published_at = now(),
               is_verified_authoritative = true,
               updated_at = now()
           WHERE id = $1`,
          [textbookId, nextVersion, actorName]
        );

        await client.query(
          `UPDATE production.central_textbook_chapters
           SET status = 'published', updated_at = now()
           WHERE textbook_id = $1`,
          [textbookId]
        );

        await client.query(
          `UPDATE production.central_textbook_media_assets
           SET immutable_locked = true,
               edition_version = COALESCE(edition_version, $2)
           WHERE textbook_id = $1`,
          [textbookId, nextVersion]
        );

        // Keep values[4] === snapshotChecksum (64-char sha256) and never overwrite a published version
        await client.query(
          `INSERT INTO production.central_textbook_versions
             (textbook_id, version_number, curriculum_version_id, publication_status, changelog,
              snapshot_checksum, created_by, published_at, snapshot_payload, immutability_locked)
           VALUES ($1, $2, $3, 'published', $4, $5, $6, now(), $7::jsonb, true)
           ON CONFLICT (textbook_id, version_number) DO UPDATE SET
             publication_status = 'published',
             changelog = EXCLUDED.changelog,
             snapshot_checksum = EXCLUDED.snapshot_checksum,
             snapshot_payload = EXCLUDED.snapshot_payload,
             immutability_locked = true,
             published_at = now()
           WHERE production.central_textbook_versions.publication_status <> 'published'
             AND COALESCE(production.central_textbook_versions.immutability_locked, false) = false`,
          [
            textbookId,
            nextVersion,
            tb.curriculum_version_id,
            options.changelog || `Published edition ${nextVersion}`,
            snapshotChecksum,
            actorName,
            JSON.stringify(snapshotPayload)
          ]
        );

        await client.query(
          `INSERT INTO production.central_textbook_editorial_reviews
             (textbook_id, reviewer_id, reviewer_role, action, notes, previous_status, new_status)
           VALUES ($1, $2, $3, 'published', $4, $5, 'published')`,
          [
            textbookId,
            actorName,
            actor.role,
            options.changelog || `Published authoritative edition ${nextVersion} (checksum ${snapshotChecksum.slice(0, 12)})`,
            tb.publication_status
          ]
        );
      });

      await this.coverageService.recomputeAndPersistCoverage(actor, textbookId);
      const published = await this.repo.getTextbookById(actor, textbookId);
      if (!published) throw new CentralTextbookError('NOT_FOUND', `Textbook ${textbookId} not found.`);

      this.observability.record(
        {
          eventCategory: 'publishing',
          eventName: 'textbook_published',
          status: 'succeeded',
          textbookId,
          durationMs: Date.now() - startedAt,
          metadata: {
            versionNumber: published.currentVersion,
            publishedBy: actorName
          }
        },
        actor
      );
      return published;
    } catch (err: unknown) {
      this.observability.record(
        {
          eventCategory: 'publishing',
          eventName: 'textbook_publish_blocked',
          status: 'blocked',
          textbookId,
          durationMs: Date.now() - startedAt,
          metadata: {
            reason: err instanceof Error ? err.message : String(err)
          }
        },
        actor
      );
      throw err;
    }
  }

  async supersedeTextbook(
    actor: VerifiedTenantPrincipal,
    textbookId: string,
    supersededByTextbookId?: string | null,
    reason?: string
  ): Promise<CentralTextbookDetail> {
    if (actor.role !== 'super_admin') {
      throw new CentralTextbookError('FORBIDDEN', 'Only central editorial administrators may supersede or withdraw textbooks.');
    }
    return this.repo.supersedeTextbook(actor, textbookId, supersededByTextbookId, reason);
  }
}
