# Curriculum Server — Textbook Generator Production Readiness Remediation Report

**Repository:** `beresdowds-afk/CurriculumServer-`  
**Date:** 2026-12-21  
**Scope:** Workstreams A–L (Curriculum Integrity, Generation Engine, Durable Background Worker, Chapter vs. Whole-Textbook QA, GCS Central Storage, AI Gateway Provenance, Migration 090, Editorial & Publishing Governance, Frontend/API Control Plane, Central Distribution, Test Suite, Observability)

---

## 1. Implementation Report

### Summary of Remediations Completed Across Workstreams A–L

- **Workstream A — Curriculum Integrity (`server/textbooks/curriculumIntegrityEngine.ts`, `server/textbooks/centralTextbookCoverageService.ts`, `server/textbooks/centralTextbookRepository.ts`, `server/textbooks/centralTextbookGenerationService.ts`)**
  - Replaced the broken `topicId: chapter.topicIds[0] || null` mapping pattern with an authoritative topic -> learning objective relationship index (`buildCurriculumRelationshipIndex`).
  - Added outline integrity validation (`validateAndGroundOutlineChapters`) that rejects fabricated topic/objective IDs and wrong-chapter objective mappings before persistence.
  - Added substantive section attribution (`resolveVerifiedSectionObjectiveMappings`) that binds each mapped learning objective to its true owning `topicId` and distinguishes explicit vs. content-verified mappings.
  - Eliminated duplicate objective mappings and duplicate citations during chapter retries/remediation via transactional delete + idempotent upsert in `saveChapterSections` and unique database indexes in Migration 090.
  - Upgraded coverage manifests to separate outline presence (`topics_included_in_outline`, `objectives_assigned_to_chapters`) from substantive section coverage (`topics_covered_by_sections`, `objectives_addressed_by_sections`, `objectives_verified`, `objectives_partially_addressed`, `objectives_missing`).
  - Stopped silently swallowing curriculum retrieval failures inside `generateChapterContent`.

- **Workstream B — Generation Engine (`server/textbooks/centralTextbookGenerationService.ts`)**
  - Implemented failure classification (`classifyGenerationFailure`: `transient`, `rate_limit`, `timeout`, `validation`, `permanent`, `cancelled`) so permanent/credential/policy failures are never blindly retried.
  - Implemented exponential backoff with jitter (`computeBackoffDelayMs`) for retryable failures.
  - Added full checkpoint restoration and partial-failure resilience in `generateFullTextbook` (`resumeTextbookId`, `completedChapterIds`, `skippedChapterIds`, `failedChapters`), preserving completed chapters when a later chapter fails and skipping already-completed chapters on resume.
  - Added cooperative cancellation checks between attempts and chapters, structured completion reports, and durable async queueing (`enqueueFullTextbookGeneration`) with idempotency-key and active-scope deduplication.
  - Enforced non-auto-publishing invariant: generated editions always remain `draft` / `pending` editorial approval.

- **Workstream C — Durable PostgreSQL-Backed Background Worker (`server/textbooks/textbookJobWorker.ts`, `server/textbooks/centralTextbookRepository.ts`)**
  - Built `TextbookGenerationJobWorker` backed exclusively by PostgreSQL (zero Redis/Kafka dependencies).
  - Implemented atomic job claiming via `FOR UPDATE SKIP LOCKED`, worker ownership (`worker_id`), lease expiration (`lease_expires_at`), periodic heartbeat renewal (`renewJobLease`), automatic expired-lease reclamation (`reclaimExpiredLeases`), global and per-textbook concurrency guards, backoff retry scheduling, `dead_lettered` terminal state after max attempts or permanent errors, and graceful shutdown draining.

- **Workstream D — Chapter QA vs. Whole-Textbook QA (`server/textbooks/textbookQualityAssuranceEngine.ts`, `server/textbooks/textbookGovernanceRepository.ts`, `packages/shared-types/src/textbookGovernance.ts`)**
  - Separated QA evaluation into explicit `evaluationMode: 'chapter' | 'whole_textbook'` with `targetChapterId` and `allCurriculumTopics`.
  - Chapter-level QA evaluates only the target chapter without falsely flagging other chapters' valid references or ungenerated chapters, and never overwrites whole-textbook `validation_passed`.
  - Whole-textbook QA runs across all required grade topics and detects ungenerated chapters, missing mandatory topics/objectives, wrong-chapter objective mappings, unsupported mappings, repetitive content (Jaccard similarity), and placeholder/missing citations.
  - Preserved mandatory human editorial approval (`requiresHumanApproval: true`).

- **Workstream E — Central Storage (`server/textbooks/centralTextbookStorage.ts`, `server/textbooks/centralTextbookService.ts`)**
  - Introduced the `TextbookStorageProvider` contract, preserving `CentralTextbookStorageProvider` (`local_durable`) for local dev/test and adding production-grade `GoogleCloudTextbookStorageProvider` (`google_cloud_storage`).
  - Uses Google Cloud ADC / Cloud Run runtime service account via `google-auth-library` (zero long-lived service account key files).
  - Enforces SHA-256 verification on read/write, path traversal rejection, immutable versioned paths (`editions/{textbookId}/v{editionVersion}/...`) with GCS `ifGenerationMatch=0` overwrite protection, pluggable signed-URL delivery interface, and storage audit logging (`central_textbooks.textbook_storage_audit_logs`).

- **Workstream F — Gemini & AI Gateway Integration (`server/textbooks/geminiTextbookAdapter.ts`, `server/ai/promptOrchestrator.ts`, `server/ai/responseValidator.ts`)**
  - Kept 100% of LLM requests routed exclusively through `CentralAiGatewayService` (zero direct SDK bypasses).
  - Added model registry support verification (`verifyConfiguredModelSupport`), full provenance capture (provider, model, authMode, promptVersion, requestId, latency, prompt/output/total tokens, estimated USD cost), explicit topic/objective IDs in `textbook_chapter` schema, bounded schema-repair retry on malformed output, and strict secret redaction (`redactSensitiveErrorText`).

- **Workstream H — Editorial & Publishing Governance (`server/textbooks/centralTextbookPublishingService.ts`, `server/textbooks/centralTextbookEditorialService.ts`)**
  - Fixed pre-publish race condition by moving all governance checks inside `withControlPlaneTransaction` after acquiring `SELECT ... FROM production.central_textbooks tb WHERE tb.id = $1 FOR UPDATE`.
  - Blocks publishing on: non-Super-Admin role, `is_test_generation = true`, missing editorial approval, failed whole-textbook QA or unresolved critical QA failures, chapters missing sections, unapproved sections, unresolved illustration contradictions, incomplete mandatory curriculum coverage, or attempting to overwrite an already-published / immutability-locked version number.
  - Persists immutable `snapshot_payload`, reproducible SHA-256 `snapshot_checksum`, and `immutability_locked = true`.
  - Fixed `supersedeTextbook` revision type (`'superseded'` -> `'supersession'`) to satisfy Migration 016's CHECK constraint.

- **Workstreams I, J, & L — Control Plane API/UI, Distribution & Observability (`server.ts`, `server/textbooks/textbookGovernanceRoutes.ts`, `server/textbooks/textbookObservability.ts`, `src/services/textbookGovernanceApiClient.ts`, `src/components/TextbookGovernanceControlPlane.tsx`)**
  - Added `POST /api/v1/platform/shared/textbooks/generate-async` (HTTP 202 returning durable job ID), `GET /api/v1/platform/shared/textbooks/generation-jobs/:id`, `POST /api/v1/platform/shared/textbooks/generation-jobs/:id/cancel`, `POST /api/v1/platform/shared/textbooks/generation-jobs/poll-worker`, and `GET /api/v1/platform/textbook-governance/observability`.
  - Updated `TextbookGovernanceControlPlane.tsx` to enqueue async jobs, poll live persisted backend progress, display completed vs. failed chapters, allow cancelling/retrying/resuming jobs, and submit drafts for editorial review.
  - Added `editionVersion` filtering and explicit `COALESCE(tb.is_test_generation, false) = false` guard on school-facing `GET /api/v1/shared/textbooks`.
  - Added structured JSON observability (`TextbookObservabilityTracker`) with strict secret redaction (`sanitizeTelemetryMetadata`) and optional PostgreSQL persistence (`central_textbooks.textbook_operational_events`).

---

## 2. Database Report

- **New Forward-Only Migration:** `src/db/migrations/090_textbook_generator_production_readiness.sql`
- **Migrations `001`–`089`:** Completely untouched.
- **PostgreSQL 17 / Supabase Compatibility:** Verified statically via `npm run test:migrations:static` (90 migrations, `supabaseCompatible: true`).
- **Key Schema Changes in Migration 090:**
  - `production.central_textbook_generation_jobs`: Added `worker_id`, `lease_expires_at`, `heartbeat_at`, `next_retry_at`, `failure_class`, `cancellation_requested`, `cancelled_at`, `dead_lettered_at`, `correlation_id`, `duration_ms`, `token_usage`, `provenance_metadata`, expanded `status` CHECK constraint to include `'dead_lettered'`, added partial `FOR UPDATE SKIP LOCKED` polling index and active-scope concurrency guard index.
  - `production.central_textbook_objective_mappings` & `central_textbooks.textbook_citations`: Added deduplication cleanup + unique indexes to prevent duplicate rows on retries.
  - `production.central_textbook_coverage_manifests`: Added granular breakdown columns (`objectives_assigned_to_chapters`, `objectives_addressed_by_sections`, `objectives_verified`, `objectives_partially_addressed`, `objectives_missing`, `coverage_breakdown`).
  - `production.central_textbook_validation_reports`: Added `evaluation_mode` (`'chapter' | 'whole_textbook'`) and `target_chapter_id`.
  - `production.central_textbook_versions`: Added `snapshot_payload`, `immutability_locked`, and `trg_prevent_published_version_mutation` trigger blocking in-place modification/deletion of published versions.
  - `production.central_textbook_media_assets`: Added `edition_version`, `is_immutable`, `storage_bucket`.
  - New Audited Tables with **Forced RLS** (`ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY`, Super Admin control-plane policies):
    - `central_textbooks.textbook_storage_audit_logs`
    - `central_textbooks.textbook_operational_events`

---

## 3. Testing Report

### Executed Automated Test & Verification Commands (All Local / Mocked Infrastructure)

| Suite / Command | Scope | Verification Environment |
| --- | --- | --- |
| `npm run test:migrations:static` | All 90 SQL migrations incl. Migration 090 invariants & PG17/Supabase static compatibility | Static SQL analyzer (No live Supabase execution) |
| `server/textbooks/centralTextbook.test.ts` | Core textbook repository, generation retries, editorial approval, publishing checksums, local storage, tenant isolation | Mocked PG pool + local temp FS |
| `server/textbooks/textbookGovernance.test.ts` | Policy hierarchy, dynamic instruction compilation, 7-dimension QA, multimodal illustration verification, governance routes | Mocked PG pool + mocked adapters |
| `server/textbooks/textbookProductionReadiness.test.ts` | Mandatory Acceptance Scenarios A–I: curriculum integrity, multi-chapter QA isolation, partial failure & resume, deduplication, durable worker (`SKIP LOCKED`, lease reclamation, dead-letter), publishing race/immutability gates, GCS provider, tenant isolation, AI Gateway provenance & secret redaction | Mocked PG pool + mocked GCS HTTP/ADC + mocked AI Gateway |
| `server/ai/aiGateway.test.ts` & `server/ai/impersonatedGeminiCredentials.test.ts` | Central AI Gateway routing, auth modes, schema validation | Mocked upstream HTTP |
| `src/components/TextbookGovernanceControlPlane.test.tsx` | SSR markup, Super Admin tabs, zero secret exposure in frontend bundle | Static React SSR test |
| `server/questionBank/instanceQuestionBank.test.ts` & `questionBankProvisioning.test.ts` | Regression check confirming zero impact on Question Bank | Mocked PG pool |
| `npm run lint:eslint` + `compile_applet` + `lint_applet` | TypeScript compilation, Vite production build, ESLint | Local Node/TS toolchain |

**Verified Local Execution Summary:**
- Automated Node/TS test suites (all 8 files listed above): **69/69 passed, 0 failed, 0 skipped**.
- Static migration verification (`npm run test:migrations:static`): **PASS** (90 migrations verified; Migration `090_textbook_generator_production_readiness.sql` checksum `c667514f9a5a6946ce7137028a0ec40575af125a9fade3ad105e2dc47c97ab36`, Forced RLS = `true`, published version immutability trigger = `true`, Supabase compatible = `true`).
- Static lint (`npm run lint:eslint`): **PASS** (0 errors, 0 warnings).
- TypeScript & Vite production build verification (`compile_applet` + `lint_applet`): verified clean before delivery.

---

## 4. Production Configuration Checklist

Before enabling live production textbook generation on Cloud Run + Supabase + GCS + Vertex AI/Gemini:

1. **Database (Supabase PostgreSQL 17):**
   - Apply `090_textbook_generator_production_readiness.sql` to staging first, then production via your controlled migration pipeline.
   - Verify Forced RLS policies on `central_textbooks.textbook_storage_audit_logs` and `central_textbooks.textbook_operational_events`.
2. **Central Textbook Storage (Google Cloud Storage):**
   - Provision a private GCS bucket (uniform bucket-level access enabled, public access prevention enforced, versioning enabled).
   - Set environment variables on Cloud Run:
     - `TEXTBOOK_STORAGE_PROVIDER=google_cloud_storage`
     - `CENTRAL_TEXTBOOK_GCS_BUCKET=<your-private-bucket-name>`
     - `CENTRAL_TEXTBOOK_GCS_PREFIX=central-textbooks` (optional)
   - Grant the Cloud Run runtime service account `roles/storage.objectAdmin` (or scoped create/read/delete) on that bucket via Workload Identity / IAM — **do not mount JSON service account keys**.
3. **AI Gateway & Gemini Credentials:**
   - Configure `AI_IMPERSONATED_SERVICE_ACCOUNT` (preferred WIF / IAM impersonation on Cloud Run) or Secret Manager-backed `GEMINI_API_KEY`.
   - Confirm `CENTRAL_TEXTBOOK_GEMINI_MODEL` is set to a centrally supported model in `ALLOWED_GEMINI_MODELS`.
4. **Durable Worker Configuration:**
   - Set `TEXTBOOK_WORKER_MAX_CONCURRENCY` (recommended `2` per Cloud Run service instance) and optionally schedule Cloud Scheduler to hit `POST /api/v1/platform/shared/textbooks/generation-jobs/poll-worker` with Super Admin service auth as a safety sweep for expired leases and backoff retries.

---

## 5. Production Readiness Assessment (5-Tier Status Classification)

| Component / Capability | Status | Evidence & Notes |
| --- | --- | --- |
| Curriculum Integrity Engine & Coverage Manifests | **IMPLEMENTED AND UNIT-VERIFIED** | Verified via `textbookProductionReadiness.test.ts` (Scenario C) and `centralTextbook.test.ts`. |
| Generation Lifecycle, Failure Classification, Backoff, Partial Failure & Resume | **IMPLEMENTED AND UNIT-VERIFIED** | Verified via `textbookProductionReadiness.test.ts` (Scenario D) and `centralTextbook.test.ts`. |
| Durable PostgreSQL Worker (`SKIP LOCKED`, Leasing, Reclamation, Dead-Letter) | **IMPLEMENTED AND UNIT-VERIFIED** | SQL & worker logic verified against mocked PG pool (Scenario E); requires staging PG17 concurrency test for live lock verification. |
| Chapter-Level vs. Whole-Textbook Independent QA Engine | **IMPLEMENTED AND UNIT-VERIFIED** | Verified via `textbookProductionReadiness.test.ts` (Scenario B) and `textbookGovernance.test.ts`. |
| Transactional Publishing Governance & Version Immutability | **IMPLEMENTED AND UNIT-VERIFIED** | Row-locked transaction & immutability guard verified in unit tests (Scenario F) + PG trigger in Migration 090; requires live PG17 trigger test in staging. |
| GCS Central Storage Adapter (`GoogleCloudTextbookStorageProvider`) | **IMPLEMENTED AND MOCK-VERIFIED ONLY** | Verified against mocked GCS HTTP + ADC token provider (Scenario G); live GCS bucket IAM, `ifGenerationMatch=0`, and signed URL signing require staging verification. |
| Central AI Gateway Provenance, Schema-Repair Retry & Redaction | **IMPLEMENTED AND MOCK-VERIFIED ONLY** | Verified via mocked AI Gateway (Scenario I); live Vertex AI / Gemini latency, token usage, and structured output stability require staging verification. |
| Migration `090_textbook_generator_production_readiness.sql` | **IMPLEMENTED AND UNIT-VERIFIED** | Passed static PG17/Supabase migration verifier; not yet executed against a live Supabase instance. |
| Super Admin Control Plane UI & Async Polling | **IMPLEMENTED AND UNIT-VERIFIED** | Builds cleanly, passes SSR/security tests; full interactive browser E2E against staging backend pending deployment. |
| School Tenant Distribution & Question Bank Separation | **IMPLEMENTED AND UNIT-VERIFIED** | Verified published-only filtering, test-gen exclusion, `editionVersion` filter, RBAC 403s, and Question Bank regression tests. |
| Live Staging/Production Cloud Build, Cloud Run, Supabase & GCS Execution | **BLOCKED BY EXTERNAL ENVIRONMENT** | This workspace has no live Supabase PG17 DB, live GCS bucket, live Vertex AI credentials, or live Cloud Build trigger access. |

---

## 6. Deployment Readiness Report

- **Code & Build Readiness:** Ready for commit and staging deployment via Google Cloud Build (`cloudbuild.yaml`). Zero retired GitHub Actions workflows were introduced; zero forbidden infrastructure (Redis/Kafka/Cloud SQL for central textbooks) was introduced.
- **Recommended Staging Rollout Sequence:**
  1. Apply Migration `090_textbook_generator_production_readiness.sql` to staging Supabase PostgreSQL 17.
  2. Configure staging Cloud Run env vars (`TEXTBOOK_STORAGE_PROVIDER=google_cloud_storage`, `CENTRAL_TEXTBOOK_GCS_BUCKET`, AI Gateway credentials).
  3. Run live staging smoke test: enqueue async generation -> verify worker lease & heartbeat -> verify chapter QA + whole-textbook QA -> upload/read media on live GCS -> human editorial approval -> immutable publish -> verify school tenant read-only discovery.
  4. Promote to production after staging verification passes.

---

## 7. Outstanding Blockers (External / Live Infrastructure Verification Required)

1. **Live Supabase PostgreSQL 17 Migration & Trigger Execution:** Migration `090` has been verified statically, but must be executed against a live staging PG17 database to verify live `FOR UPDATE SKIP LOCKED` concurrency under multiple workers and live `trg_prevent_published_version_mutation` enforcement.
2. **Live GCS Bucket IAM, ADC & Signed URLs:** `GoogleCloudTextbookStorageProvider` has been verified with mocked HTTP/ADC; live staging verification is required to validate Cloud Run runtime service account IAM permissions, `ifGenerationMatch=0` behavior, and GCS V4 URL signing if signed URLs are enabled.
3. **Live Vertex AI / Gemini End-to-End Generation Run:** Live model latency, real token counts, and real curriculum-grounded JSON output adherence must be validated against the live AI Gateway credentials in staging before opening production traffic.
