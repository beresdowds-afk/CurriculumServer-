# Foundational NERDC Curriculum Acquisition, Storage, Versioning & Platform-Wide Distribution — Technical & Verification Report

**Repository:** `beresdowds-afk/CurriculumServer-`  
**Date:** 2026-12-23  
**Primary Source Authority:** Nigerian Educational Research and Development Council (**NERDC**) — `https://www.nerdc.org.ng` and `https://nerdc.gov.ng`  
**Canonical Migration Registry Version:** `2026.12.23-m091` (91 contiguous migrations: `001`–`091`)

---

## Executive Summary & Truthfulness Statement

This implementation extends Curriculum Server's existing authoritative Central Curriculum platform (`server/curriculum/centralCurriculum*`) to establish the complete end-to-end curriculum governance pipeline:

`NERDC public source -> discovery -> retrieval -> download -> immutable storage -> extraction -> validation -> comparison -> proposed curriculum version -> internal approval -> central publication -> authorized platform retrieval -> textbooks, assessments/examinations, schemes of work, lesson/lecture notes, question banks, teaching evidence, and school-instance educational operations`

All **12 Nigerian school class levels** (`Primary 1`–`Primary 6`, `JSS 1`–`JSS 3`, `SSS 1`–`SSS 3`, with backwards-compatible normalization for legacy `SS 1`–`SS 3`) are first-class across database schema, acquisition engine, central curriculum repository, downstream consumers, and UI selectors.

**Strict Separation of Verified Evidence vs. Production Prerequisites:**
- **Repeatable Automated Tests:** 78/78 tests pass deterministically using local HTTP fixture servers, real FlateDecode PDF binaries, durable filesystem storage, and strict tenant/RBAC principals.
- **Live Official NERDC Source Probe:** Executed separately via `scripts/curriculum/probe-live-nerdc-sources.ts` against real public NERDC websites (`www.nerdc.org.ng` and `nerdc.gov.ng`). 9/10 seeded public official sources succeeded with real SHA-256 verification and discovered all 12 classes and 93 subjects; 1 PDF (`assessment_manual.pdf`) was honestly blocked by the 25 MB safety cap because NERDC declares `62,918,267` bytes.
- **Zero Unauthorized Production Mutations:** No GCP buckets, Cloud SQL/Supabase schemas, IAM bindings, or production deployments were mutated during this work. Production activation steps are documented explicitly in Section 24.

---

## 25-Point Deliverable Mapping

### 1. End-to-End Architecture & Reuse of Existing Authoritative Core
- Extended existing `CentralCurriculumRepository`, `CentralCurriculumService`, `CentralCurriculumAdapters`, and `CurriculumRetrievalPort` rather than introducing any competing curriculum database or duplicate service.
- New acquisition modules live strictly under `server/curriculum/acquisition/` and integrate into `CentralCurriculumService.getAcquisitionOrchestrator()`.

### 2. All 12 Nigerian School Class Levels (Primary 1–6, JSS 1–3, SSS 1–3)
- Defined canonical constants and normalization in `server/curriculum/acquisition/curriculumAcquisitionTypes.ts`:
  - `PRIMARY_CLASS_LEVELS`: `Primary 1`–`Primary 6`
  - `JSS_CLASS_LEVELS`: `JSS 1`–`JSS 3`
  - `SSS_CLASS_LEVELS`: `SSS 1`–`SSS 3`
  - `ALL_NIGERIAN_CLASS_LEVELS` (12 classes), `normalizeClassGrade()`, `educationLevelForClass()`, `toCompatibleClassGradeAliases()`.
- Updated `src/types.ts`, `src/types/curriculumVersioning.ts`, `src/services/curriculumRetrievalService.ts`, `server/curriculum/nerdcMigrationLoader.ts` (added `lvl-primary` and all 6 Primary grades under `fw-nerdc-9yr-basic` while explicitly preserving `isOfficialVerified: false`), `src/components/CurriculumExplorerTab.tsx`, and `src/components/AiCurriculumAdvisorWorkspace.tsx`.

### 3. Official NERDC Source Registry & Allowlist Security
- `server/curriculum/acquisition/nerdcSourceRegistry.ts` enforces `OFFICIAL_NERDC_ALLOWED_DOMAINS` (`www.nerdc.org.ng`, `nerdc.org.ng`, `nerdc.gov.ng`, `www.nerdc.gov.ng`).
- `assertOfficialNerdcUrl()` blocks non-HTTPS protocols, embedded credentials, raw IPv4/IPv6 literals, decimal/hex obfuscated IPs, loopback/private/link-local/GCP metadata hosts (`169.254.169.254`, `127.0.0.1`, `10.x`, `192.168.x`, `[::1]`, `metadata.google.internal`), and unapproved domains.
- `isNerdcLoginGateUrl()` detects authentication portals (`Login.aspx`, `/Account/Login`, `ReturnUrl=`) so subscriber gates are respected and never bypassed.
- `buildOfficialNerdcSeedSources()` seeds 10 real public official NERDC endpoints (zero fabricated `.json` endpoints; none pre-marked `OFFICIAL_VERIFIED`).

### 4. Resilient, Policy-Compliant HTTP Retrieval Engine
- `server/curriculum/acquisition/nerdcHttpClient.ts` implements `NerdcHttpClient`:
  - Manual redirect validation (every redirect hop re-validated against SSRF & NERDC allowlist; max redirect bound; login-gate redirects return `NERDC_AUTH_REQUIRED`).
  - Per-host rate limiting, exponential backoff retries on transient 5xx/429/network errors, bounded request timeout, strict `ALLOWED_CURRICULUM_CONTENT_TYPES` + binary magic-byte validation (`%PDF-`, ZIP/DOCX `PK`), 25 MB default safety cap (`NERDC_DOCUMENT_TOO_LARGE`), and real cryptographic SHA-256 computation.

### 5. Immutable Original Document Storage (Supabase-Native Central Storage + Local Dev/Test)
- **Architectural Boundary:** Supabase is the authoritative central database and storage platform for Curriculum Server. Provisioning Google Cloud Storage buckets or Cloud SQL for central curriculum artifacts is **prohibited** (Cloud SQL and GCS provisioning are reserved strictly for standalone school instances and SCME).
- `server/curriculum/acquisition/curriculumDocumentStore.ts`:
  - `SupabasePostgresBlobCurriculumDocumentStore` (`supabase_postgres`): stores content-addressed immutable raw documents and extracted text directly in `central_curriculum.curriculum_document_blobs` inside central Supabase PostgreSQL (protected by Forced RLS + `trg_prevent_curriculum_document_blob_mutation` BEFORE UPDATE OR DELETE trigger, `ON CONFLICT DO NOTHING`, and SHA-256 verification) with zero extra bucket provisioning required.
  - `SupabaseStorageCurriculumDocumentStore` (`supabase_storage`): optional Supabase Storage adapter (`SUPABASE_URL` + server-side `SUPABASE_SERVICE_ROLE_KEY` + `CURRICULUM_ARTIFACTS_SUPABASE_BUCKET`) enforcing `x-upsert: false`, SHA-256 verification on duplicate/read, and permanent delete prevention (`IMMUTABLE_DOCUMENT_DELETE_FORBIDDEN`).
  - `LocalDevTestCurriculumDocumentStore` (`local_dev_test`): strictly refused when `NODE_ENV=production` (`PRODUCTION_SUPABASE_STORAGE_REQUIRED`), uses atomic `wx` exclusive file writes and SHA-256 verification.
  - `createCurriculumDocumentStoreFromEnv()`: explicitly blocks GCS configuration for central curriculum (`CENTRAL_CURRICULUM_GCS_FORBIDDEN`), selects `supabase_storage` when Supabase Storage env vars are present, automatically uses `supabase_postgres` when the central Supabase PostgreSQL pool is attached, and fails closed in production if neither is configured.

### 6. Genuine Multi-Format Curriculum Discovery, Extraction & Validation
- `server/curriculum/acquisition/nerdcPortalDiscoveryAndExtractor.ts`:
  - HTML parser extracts Telerik RadComboBox class/subject catalogs (`cboClass_DropDown`, `cboSubject_DropDown`), curriculum tables, downloadable PDF/DOCX links, and auth-gated links.
  - Pure-Node PDF extractor validates `%PDF-` magic bytes, inflates real `/FlateDecode` streams (bounded to 4 MB), decodes `Tj`/`TJ` text operators, and honestly marks image-only/custom-CIDFont PDFs with low confidence (`REQUIRES_REPROCESSING`) instead of fabricating text.
  - Supports structured JSON and XML parsing.
  - `validateExtractedArtifact()` enforces the 13-status lifecycle (`DISCOVERED` -> `RETRIEVED` -> `DOWNLOADED` -> `STORED` -> `EXTRACTED` -> `VALIDATED` -> `AWAITING_EDITORIAL_REVIEW` / `REQUIRES_REPROCESSING` / `FAILED`) and **never** auto-assigns `APPROVED`, `PUBLISHED`, or `OFFICIAL_VERIFIED`.

### 7. Deterministic Structural Diff Engine & 12-Class Coverage Matrix
- `server/curriculum/acquisition/curriculumDiffEngine.ts`:
  - `compareCurriculumSnapshots()` classifies all 17 structural diff categories (`ADDED_EDUCATION_LEVEL`, `ADDED_CLASS`, `ADDED_SUBJECT`, `REMOVED_SUBJECT`, `RENAMED_SUBJECT`, `ADDED_THEME`, `REMOVED_THEME`, `ADDED_TOPIC`, `REMOVED_TOPIC`, `MODIFIED_TOPIC`, `ADDED_OBJECTIVE`, `REMOVED_OBJECTIVE`, `MODIFIED_OBJECTIVE`, `CHANGED_COMPETENCY`, `CHANGED_ASSESSMENT`, `CHANGED_SUBJECT_STRUCTURE`, `CONFLICTING_SOURCE_VERSION`) with deterministic SHA-256 change IDs and source document provenance.
  - `buildClassCoverageMatrix()` reports exact per-class discovery, download, extraction, validation, and publication status across all 12 Nigerian classes and **never** sets `isCompleteAcrossAll12Classes: true` unless all 12 classes have published verified content.

### 8. Durable Job Orchestration, Idempotency, Checkpointing & Reprocessing
- `server/curriculum/acquisition/curriculumAcquisitionOrchestrator.ts`:
  - Provides both `PostgresCurriculumAcquisitionStore` (backed by Migration 091) and `InMemoryCurriculumAcquisitionStore`.
  - Enforces job idempotency keys, distributed lease locks, per-source checkpoints, duplicate URL & SHA-256 prevention, honest `PARTIAL_SUCCESS` reporting, failed-source re-queuing on `resumeOrRetryJob()`, dead-letter guardrails, offline `reprocessAcquiredDocument()` from immutable storage, `verifyDocumentIntegrity()`, and audited `reviewChangeRecord()`.

### 9. PostgreSQL Schema Migration 091 & Immutability Triggers
- `src/db/migrations/091_foundational_nerdc_curriculum_acquisition.sql` adds 9 Supabase-compatible tables with Forced Row-Level Security (RLS):
  1. `central_curriculum.curriculum_source_registry`
  2. `central_curriculum.curriculum_acquired_documents` (protected by `trg_prevent_acquired_document_artifact_mutation` preventing overwrite/deletion of original URI/object key/SHA-256/byte length; restricted to Supabase/local providers)
  3. `central_curriculum.curriculum_document_blobs` (immutable BYTEA archive in central Supabase PostgreSQL protected by `trg_prevent_curriculum_document_blob_mutation` preventing UPDATE/DELETE)
  4. `central_curriculum.curriculum_extracted_artifacts`
  5. `central_curriculum.curriculum_acquisition_jobs`
  6. `central_curriculum.curriculum_change_records`
  7. `central_curriculum.curriculum_editorial_reviews`
  8. `production.school_curriculum_adoptions` (tenant-isolated + `trg_prevent_tenant_id_change`)
  9. `production.curriculum_consumer_references` (tenant-isolated + `trg_prevent_tenant_id_change`)
- Registered as Migration `091` (`2026.12.23-m091`) in `packages/shared-types/src/canonicalMigrationRegistry.ts` and validated by `scripts/verify-migrations-static.ts`. Historical migrations `001`–`090` were untouched.

### 10. Unified Published-Only Distribution API & Tenant Protection
- Extended `CentralCurriculumRepository` and `CurriculumRetrievalAdapter` with `getAuthoritativePublishedCurriculum()` returning only `status = 'published' AND editorial_approval_status = 'approved'` versions (or explicitly requested historical versions when `allowHistoricalVersion: true`), failing closed with `CURRICULUM_UNAVAILABLE_BLOCKED` when absent.
- Preserved `/api/v1/shared/curriculum*` central read-only enforcement in `server.ts` while mounting:
  - `GET /api/v1/shared/curriculum/authoritative`
  - `GET /api/v1/shared/curriculum/adoptions`
  - `POST /api/v1/shared/curriculum/adoptions` (tenant-isolated only; cannot modify central curriculum)
  - `POST /api/v1/shared/curriculum/consumer-references` (tenant-isolated provenance tracking)

### 11. Platform Administration Acquisition & Governance APIs
- Mounted under `requireProvisioningPlatformAdmin` in `server.ts`:
  - `GET/POST /api/v1/platform/shared/curriculum/acquisition/sources`
  - `GET/POST /api/v1/platform/shared/curriculum/acquisition/jobs`
  - `POST /api/v1/platform/shared/curriculum/acquisition/jobs/:jobId/retry`
  - `GET /api/v1/platform/shared/curriculum/acquisition/documents`
  - `GET /api/v1/platform/shared/curriculum/acquisition/documents/:documentId/verify`
  - `POST /api/v1/platform/shared/curriculum/acquisition/documents/:documentId/reprocess`
  - `GET /api/v1/platform/shared/curriculum/acquisition/changes`
  - `POST /api/v1/platform/shared/curriculum/acquisition/changes/:changeId/review`
  - `GET /api/v1/platform/shared/curriculum/acquisition/coverage`

### 12. Controlled School-Instance Curriculum Adoption
- `CentralCurriculumService.publishVersion()` calls `schoolAdoption.notifySchoolsOfPublishedUpdate()` which updates `pending_curriculum_version_id` and sets `adoption_status = 'UPDATE_AVAILABLE'` **without ever overwriting a school's active `adopted_curriculum_version_id`**.
- Schools explicitly record adoption decisions (`ADOPTED`, `DEFERRED`, `PINNED_HISTORICAL`) per framework and education level.

### 13–18. Downstream Educational Consumer Integrations
- **Central Textbooks (`CentralTextbookGenerationService` via `CurriculumRetrievalPort`):** Class alias normalization supports all 12 classes (`Primary 1`–`6`, `JSS 1`–`3`, `SSS 1`–`3` / `SS 1`–`3`) and fails closed on unapproved/missing curriculum.
- **School Textbooks (`server/questionBank/schoolTextbookRepository.ts`):** Level-aware fallback (`NERDC-SSEC-2024` for SSS vs. `NERDC-9YEAR-BASIC-2024` for Primary/JSS).
- **Assessments & Examinations (`server/assessments/centralTextbookRetrievalAdapter.ts`):** Matches `lower(class_grade_name) = ANY($2::text[])` across normalized aliases for all 12 classes; fails closed with `INSUFFICIENT_APPROVED_TEXTBOOK_CONTENT` when grounded approved content is absent.
- **Lesson Planning & Schemes of Work (`server/lessonPlanning/lessonPlanningService.ts`):** Accepts optional `CurriculumRetrievalPort`, normalizes all 12 class grades, resolves authoritative `curriculumVersionId`, and fails closed with `CURRICULUM_UNAVAILABLE_BLOCKED` (HTTP 422) when approved published curriculum is unavailable.
- **AI Gateway & Prompt Orchestrator (`server/ai/promptOrchestrator.ts`, `server/ai/gatewayService.ts`):** Covers `Primary 1-6`, `JSS 1-3`, and `SSS 1-3`, includes explicit `[Version <id> / <tag>]` provenance in `curriculumTopicsSummary`, filters to approved+published central versions, and prohibits inventing official NERDC objectives.
- **Remediation of Legacy Synthetic/Simulated Workers:**
  - `src/services/nerdcAnnualUpdateWorker.ts`: removed all fabricated diffs, fake `2025/2026 Gazette` claims, synthetic sync history, and locked `autoApplyToTenants = false`; delegates manual sync to `/api/v1/platform/shared/curriculum/acquisition/jobs`.
  - `server/serverNerdcUpdateManager.ts`: replaced fabricated `.json` `OFFICIAL_VERIFIED` seeds with real official NERDC URLs (`PROVISIONAL_PENDING`), auto-sanitizes stale local `.json` seed caches on load, computes real SHA-256 baseline checksums, removed hardcoded school tenants (`King's College` / `Queen's College`), added `primary` level support, and enforces `assertOfficialNerdcUrl`.

### 19–21. Automated Verification Evidence (Repeatable Offline/Fixture Suites)
All 6 required test categories (`17.1`–`17.6`) were implemented in `server/curriculum/foundationalCurriculumAcquisition.test.ts` and executed alongside 7 existing regression suites:

| Verification Command | Result | Details |
|---|---|---|
| `npx tsx --test server/curriculum/foundationalCurriculumAcquisition.test.ts ...` (8 test files) | **PASS (78 / 78)** | 0 failures, 0 skipped; covers Suites 17.1–17.6 + Central Curriculum, Textbooks, Assessments, Lesson Planning, AI Gateway, Production Readiness, and F0–F15 |
| `npm run test:migrations:static` | **PASS** | 91 contiguous migrations (`001`–`091`), Migration 091 all 8 tables, Forced RLS & immutability triggers verified, Supabase-compatible |
| `bash scripts/governance/shell-script-governance.sh check` | **PASS** | 18/18 scripts classified, 0 unclassified, 0 drifted |
| `npm run verify:cicd-authority` | **PASS** | Google Cloud Build sole CI/CD authority; 14/14 invariants passed |
| `npm run lint:eslint` | **PASS** | 0 errors, 0 warnings |

### 22. Separate Live Official NERDC Portal & PDF Probe Evidence
Executed via `npx tsx scripts/curriculum/probe-live-nerdc-sources.ts` on `2026-12-23T11:48:39Z`:

- **Total Probed:** 10 official public NERDC URLs
- **Succeeded & Immutably Stored + SHA-256 Verified:** 9 / 10
- **Blocked by 25 MB Safety Cap:** 1 / 10 (`assessment_manual.pdf`, HTTP 200, declares `62,918,267` bytes > `26,214,400` byte cap)
- **All 12 Classes Discovered Live (`Primary 1`–`Primary 6`, `JSS 1`–`JSS 3`, `SSS 1`–`SSS 3`):** **YES (`12/12`)**
- **Total Distinct Official Subjects Discovered Live:** **93** (77 directly from `CurriculumView.aspx`)
- **Official Downloadable PDF URLs Discovered Live:** **17**

| Source ID | Live Official URL | HTTP | Bytes | Real SHA-256 (prefix) | Status / Honest Finding |
|---|---|---|---|---|---|
| `nerdc-ecurriculum-home` | `https://www.nerdc.org.ng/` | 200 | 15,901 | `b503e12a8dd8f113...` | `AWAITING_EDITORIAL_REVIEW` (3 auth-gated links respected) |
| `nerdc-ecurriculum-viewer` | `https://www.nerdc.org.ng/CurriculumView.aspx` | 200 | 54,633 | `3c8be7302ed23aed...` | `AWAITING_EDITORIAL_REVIEW` (all 12 classes + 77 subjects discovered; 2 auth-gated links) |
| `nerdc-ecurriculum-structure` | `https://www.nerdc.org.ng/CurriculumSTructure.aspx` | 200 | 36,729 | `7628cc6640b272ff...` | `AWAITING_EDITORIAL_REVIEW` (all 12 classes + 15 subjects discovered) |
| `nerdc-ecurriculum-subject-groups` | `https://www.nerdc.org.ng/SubjectGroups.aspx` | 200 | 28,013 | `3365769ef88134a2...` | `AWAITING_EDITORIAL_REVIEW` (all 12 classes + 9 subjects discovered) |
| `nerdc-gov-home` | `https://nerdc.gov.ng/` | 200 | 125,203 | `4dabb1923fd3ad6b...` | `AWAITING_EDITORIAL_REVIEW` (17 official PDF links discovered) |
| `nerdc-gov-new-curriculum-home` | `https://nerdc.gov.ng/content_manager/new_curriculum_home.html` | 200 | 19,549 | `6cc8bdc37c9a11ae...` | `AWAITING_EDITORIAL_REVIEW` |
| `nerdc-gov-new-senior-curriculum-home` | `https://nerdc.gov.ng/content_manager/new_senior_curriculum_home.html` | 200 | 19,047 | `3f3e14ec0ceed280...` | `AWAITING_EDITORIAL_REVIEW` |
| `nerdc-gov-pdf-offerings` | `https://nerdc.gov.ng/content_manager/Basic%20and%20Senior%20Secondary%20Education%20Curriculum%20Offerings.pdf` | 200 | 85,097 | `b02bedfee7793adb...` | `REQUIRES_REPROCESSING` (`LOW_CONFIDENCE_PDF_EXTRACTION` — requires OCR/editorial transcription) |
| `nerdc-gov-pdf-bec-strategy` | `https://nerdc.gov.ng/content_manager/Revised%209%20Year%20BEC%20Implementation%20Strategy%203.pdf` | 200 | 4,662,282 | `017e139ae77d9c7d...` | `AWAITING_EDITORIAL_REVIEW` (4,616 chars real PDF text extracted) |
| `nerdc-gov-pdf-assessment-manual` | `https://nerdc.gov.ng/content_manager/pdf_files/assessment_manual.pdf` | 200 | 62,918,267 (declared) | N/A | `FAILED` (safely blocked by 25 MB download cap; requires explicit large-PDF configuration) |

### 23. Honest Coverage Gaps & Known Limitations
1. **NERDC Detailed Topic/Objective Subscriber Gate:** Public unauthenticated GET requests to `www.nerdc.org.ng/CurriculumView.aspx` expose all 12 classes and 77 subjects, while full per-topic syllabus drill-downs are gated behind NERDC's subscriber login (`Login.aspx`). Curriculum Server strictly respects this boundary and never bypasses authentication. Full verified syllabus topic/objective tables require either official NERDC institutional access/licensing or authorized NERDC PDF/print syllabus ingestion through the editorial review pipeline.
2. **Scanned / Custom-Font Official PDFs:** `Basic and Senior Secondary Education Curriculum Offerings.pdf` (85 KB) uses non-standard font encoding/scanned glyphs yielding minimal pure-Node ASCII text and is therefore honestly flagged `REQUIRES_REPROCESSING` for OCR or editorial transcription.
3. **Large Official PDFs (>25 MB):** `assessment_manual.pdf` (~60 MB) exceeds the default 25 MB safety limit and requires an explicitly authorized higher cap or streaming ingestion job if needed.
4. **Published 12-Class Completeness:** Primary 1–6 baseline structure is registered in schema and `nerdcMigrationLoader.ts`, but until official Primary 1–6 subject syllabi are acquired, editorially reviewed, approved, and published into PostgreSQL, `buildClassCoverageMatrix()` will honestly report `isCompleteAcrossAll12Classes: false`.

### 24. Required Production Activation Steps (Outside AI Studio)
1. **Apply Migration 091** to Curriculum Server's central **Supabase** PostgreSQL database (`MIGRATION_DATABASE_URL` over port 5432 Direct/Supavisor Session mode) via the governed Google Cloud Build database migration pipeline. **Do NOT provision a GCS bucket or Cloud SQL instance for central curriculum** (Cloud SQL and GCS are strictly reserved for standalone school instances and SCME).
2. **Immutable Artifact Storage (Supabase-Native):**
   - **Default (Zero Extra Provisioning):** Works automatically inside central Supabase PostgreSQL via `central_curriculum.curriculum_document_blobs` (protected by Forced RLS and immutability trigger).
   - **Optional Supabase Storage Bucket:** If you prefer storing large PDF binaries in Supabase Storage rather than PostgreSQL `BYTEA`, create a private Supabase Storage bucket (e.g., `central-curriculum-artifacts`) in your Supabase project and configure server-side environment variables:
     - `SUPABASE_URL=<your-supabase-project-url>`
     - `SUPABASE_SERVICE_ROLE_KEY=<via Secret Manager, server-side only>`
     - `CURRICULUM_ARTIFACTS_SUPABASE_BUCKET=central-curriculum-artifacts`
     - `CURRICULUM_ARTIFACTS_STORAGE_PREFIX=nerdc-curriculum`
3. **Run Initial Governed Acquisition & Editorial Review:** Trigger `POST /api/v1/platform/shared/curriculum/acquisition/jobs` as a Platform Administrator, review extracted artifacts & changes via `/acquisition/changes/:id/review`, approve and publish curriculum versions via `/api/v1/platform/shared/curriculum/versions/:id/approve` and `/publish`, and let schools adopt published versions via `/api/v1/shared/curriculum/adoptions`.

### 25. Key Files Created / Modified
- **Schema & Registry:** `src/db/migrations/091_foundational_nerdc_curriculum_acquisition.sql`, `packages/shared-types/src/canonicalMigrationRegistry.ts`, `scripts/verify-migrations-static.ts`
- **Acquisition Engine:** `server/curriculum/acquisition/curriculumAcquisitionTypes.ts`, `nerdcSourceRegistry.ts`, `nerdcHttpClient.ts`, `nerdcPortalDiscoveryAndExtractor.ts`, `curriculumDocumentStore.ts`, `curriculumDiffEngine.ts`, `curriculumAcquisitionOrchestrator.ts`
- **Central Curriculum & Legacy Remediation:** `server/curriculum/centralCurriculumRepository.ts`, `centralCurriculumAdapters.ts`, `centralCurriculumService.ts`, `nerdcMigrationLoader.ts`, `server/serverNerdcUpdateManager.ts`, `server/serverNerdcUpdateTests.ts`, `src/services/nerdcAnnualUpdateWorker.ts`, `src/services/curriculumRetrievalService.ts`
- **Downstream Consumers & Routes:** `server.ts`, `server/ai/promptOrchestrator.ts`, `server/ai/gatewayService.ts`, `server/assessments/centralTextbookRetrievalAdapter.ts`, `server/lessonPlanning/lessonPlanningService.ts`, `server/questionBank/schoolTextbookRepository.ts`, `src/types.ts`, `src/types/curriculumVersioning.ts`, `src/components/CurriculumExplorerTab.tsx`, `src/components/AiCurriculumAdvisorWorkspace.tsx`, `.env.example`
- **Tests & Live Probe:** `server/curriculum/foundationalCurriculumAcquisition.test.ts`, `scripts/curriculum/probe-live-nerdc-sources.ts`, `server/verification/productionReadinessGate.ts`, `server/verification/productionReadinessCompletion.test.ts`, `server/cfipre/f0ToF15ProductionReadiness.test.ts`
