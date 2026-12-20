# End-to-End School Provisioning Architecture & Production Readiness Guide

**Status**: Code, Governance, & Dry-Run Verified — Live GCP Commissioning Pending Operator Execution (`CONDITIONALLY READY`)  
**Authoritative Orchestrator**: `FeatureProvisioningOrchestrator` (`server/features/provisioningOrchestrator.ts`)  
**Authoritative CI/CD & Deployment Execution Plane**: Google Cloud Build (GitHub Actions completely retired; `0` workflows in `.github/workflows/`)

---

## 1. End-to-End School Provisioning Architecture
School onboarding and commissioning operate as a single unified, durable lifecycle coordinated by `FeatureProvisioningOrchestrator` (no competing orchestrator exists). Registration (`SchoolProvisioningRepository`), commercial authorization (`commercialAuthorizationVerifier.ts`), readiness assessment (`CFIPRE`), independent authorization (`PIAM`), governed infrastructure execution (`CS-IIME` + `TenantDatabaseProvisioningService`), Cloud Build deployment verification, School Intelligence Layer (`SIL`) configuration, and `SIRAT` identity activation form one state-enforced chain from `registration_received` to `operational`.

## 2. Database Allocation Strategy & Strict Isolation Boundaries
| Plane / Workload | Authoritative Engine | Isolation Boundary |
|---|---|---|
| **Central Curriculum Server (`unified-backend`)** | Supabase PostgreSQL 17 (`curriculum-postgres-runtime-url`) | Forced RLS, restricted non-owner/NOBYPASSRLS runtime role. |
| **SCME (`curriculum-scme`)** | Dedicated Google Cloud SQL PostgreSQL 17 (`curriculum_scme`, `curriculum-scme-postgres-runtime-url`) | Physically separated from central DB and from all school DBs; zero Supabase fallback; `RESERVED_SCME_DATABASE_NAMES` rejects any school DB named `curriculum_scme`. |
| **Standalone School — `shared_database`** | Supabase PostgreSQL 17 (`supabase_postgres`) | Forced RLS + tenant-scoped context; never assigned to Cloud SQL. |
| **Standalone School — `dedicated_database`** | EastForte Corporate Google Cloud SQL PostgreSQL 17 (`cloud_sql_postgres`) | Dedicated DB/role/secret per school; **NEVER silently falls back to `shared_database`/Supabase**. |
| **Standalone School — `dedicated_infrastructure`** | Customer-Owned GCP Project Cloud SQL PostgreSQL 17 (`cloud_sql_postgres`) | Requires validated `deployment.customerProjectId` and independent PIAM approval; **NEVER silently falls back to `shared_database`**. |

## 3. SCME Dedicated Cloud SQL Architecture & Isolation Boundaries
SCME runs as an independent Cloud Run service (`deploy/cloud-run/curriculum-scme-service.yaml`, built via `deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml`) bound exclusively to its dedicated Cloud SQL PG17 database (`curriculum_scme`). Runtime enforcement in `server/scme/scmeDatabaseRuntime.ts` rejects Supabase hosts/URLs and enforces a 15-point commissioning gate (`server/scme/scmeCommissioningGate.ts`). School runtimes receive secrets only via governed Secret Manager / SCME references and are strictly verified (`scmeDatabaseAccessBlocked: true`) to hold zero direct SCME database access.

## 4. Provisioning State Machine (30 Canonical States)
Defined in `server/provisioning/schoolProvisioningLifecycle.ts` and enforced by `assertValidSchoolLifecycleTransition()`:
`registration_received` → `registration_validated` → `commercial_authorization_pending` → `commercial_authorized` → `cfipre_assessment_pending` → `cfipre_approved` → `piam_approval_pending` → `piam_approved` → `provisioning_queued` → `database_provisioning_in_progress` → `database_provisioned` → `migrations_in_progress` → `migrations_verified` → `storage_provisioning_in_progress` → `storage_provisioned` → `application_deployment_in_progress` → `application_deployed` → `school_configuration_in_progress` → `school_configuration_completed` → `sirat_identity_initializing` → `sirat_identity_ready` → `admin_invitation_pending` → `admin_invitation_sent` → `admin_activated` → `commissioning_verification_in_progress` → `operational` (with governed error/lifecycle states `failed`, `recovery_pending`, `suspended`, `cancelled`).

Illegal state jumps (e.g., `registration_received → operational` or `admin_invitation_sent → operational`) throw `INVALID_PROVISIONING_LIFECYCLE_TRANSITION`.

## 5. Asynchronous Execution & Transactional Outbox Design
- `initiateSchoolProvisioningLifecycle(..., { executionStrategy: 'async' })` validates registration, runs commercial/CFIPRE/PIAM pre-queue gates, writes a durable `school.provisioning.queued` transactional outbox event, and returns immediately in `provisioning_queued` without blocking HTTP.
- Concurrency protection (`acquireLock` / `releaseLock`) blocks overlapping execution or duplicate concurrent retries (`CONCURRENT_PROVISIONING_LOCKED`, HTTP `409`).

## 6. Commercial Authorization & Payment Verification Flow
Implemented in `server/provisioning/commercialAuthorizationVerifier.ts` and enforced on `POST /api/v1/schools/provision`:
1. Untrusted client/browser payment flags (`paid`, `paymentConfirmed`, `isPaid`, `bypassPayment`, etc.) are rejected immediately (`400 UNTRUSTED_PAYMENT_CONFIRMATION_FLAG`).
2. Unsafe placeholder values (`manual-approval-required`, `manual_approval_required`, `bypass`, etc.) are removed from registration UIs and rejected (`422 UNSAFE_COMMERCIAL_PLACEHOLDER_REJECTED`).
3. Only **published** Price Books are accepted; draft Price Books fail (`422 DRAFT_PRICE_BOOK_REJECTED`); stale versions and tampered client amounts fail (`409`).
4. Provisioning advances ONLY upon verified backend payment settlement (`verified_paid`) OR an unexpired, backend-verified deferred/credit arrangement (`verified_deferred_credit`). Missing payment halts honestly at `commercial_authorization_pending` (`402`).

## 7. CFIPRE, PIAM & CS-IIME Governance Integration
- **CFIPRE**: Evaluates feature eligibility, readiness, and template validity prior to queueing.
- **PIAM**: Mandatory independent approval with requester/approver separation for `dedicated_database`, `dedicated_infrastructure`, and privileged infrastructure operations.
- **CS-IIME + TenantDatabaseProvisioningService**: Governed infrastructure execution with audit trails and zero silent simulation.

## 8. Application Template Readiness & Deployment Architecture
- Legacy readiness bug fixed in `server/db/readiness.ts` via `evaluateApplicationTemplateReadiness()` (`src/data/applicationInstanceConfiguration.ts`): readiness now evaluates the authoritative published provisionable template (`school-standard@1`) plus mandatory `SIRAT` (`school_instance_authentication_template`) instead of the legacy draft `school_administration_identity` template.
- **Cloud Build Deployment Governance** (`validateCloudBuildDeploymentEvidence`):
  - Enforces immutable `@sha256:` container image digests (mutable `:latest` tags rejected).
  - Enforces provenance attestation, runtime service account binding, SCME secret bindings, and SCME DB blocking.
  - Enforces topology boundary: `shared_database → shared_multi_tenant`; `dedicated_database` / `dedicated_infrastructure → isolated_standalone`.
  - Verifies runtime `/health`, DB connectivity, SIRAT readiness, and requested features before advancing to `application_deployed`.

## 9. Storage Isolation Architecture
`validateStorageProvisioningEvidence()` requires tenant-scoped prefixes bound to immutable `tenantId`, private access, uniform bucket-level access, encryption at rest, quota enforcement, and explicit cross-tenant access rejection proof.

## 10. SIRAT Identity & Initial Administrator Onboarding Flow
- SIRAT initializes tenant-scoped identity boundaries and seeds school RBAC roles before invitation dispatch.
- Invitation delivery explicitly tracks **`queued`**, **`sent`**, **`delivered`**, **`bounced`**, and **`failed`** states (in both lifecycle state and `SchoolProvisioningRepository` SQL projection).
- Activation tokens are high-entropy (`32` random bytes), stored ONLY as SHA-256 hashes, verified via `timingSafeEqual`, strictly one-time (replay rejected with `TOKEN_ALREADY_USED`), time-limited (`TOKEN_EXPIRED`), and revocable/reissuable (`TOKEN_REVOKED`).
- Schools CANNOT transition to `operational` until administrator activation AND 10-point commissioning verification succeed.

## 11. Mandatory School Intelligence Layer (SIL) Provisioning
`school_configuration_in_progress → school_configuration_completed` requires `silProvisioned === true` and `silAiGatewayBound === true` (bound to centrally managed `central_ai_gateway`), ensuring every provisioned school includes SIL.

## 12. Failure Recovery, Retry & Idempotency Playbook
- `idempotencyKey` + `requestHash` deduplicate retries safely and reject payload mutations (`409 IDEMPOTENCY_CONFLICT`).
- Failures transition cleanly to `failed`, preserve immutable `tenantId` and all verified `checkpoints` (`database`, `migrations`, `storage`, `applicationDeployment`, `schoolConfiguration`, `siratIdentity`, `invitation`), and never destructively delete completed work.
- `retrySchoolProvisioningOperation()` transitions `failed → recovery_pending`, skips already-verified stages (`skipped_from_checkpoint`), and resumes cleanly from the failed step.

## 13. Security Boundaries & Non-Bypassable Controls
- Zero hardcoded secrets; zero browser-trusted payment or authorization flags; fail-closed CFIPRE/PIAM/commercial/SCME gates; forced RLS + NOBYPASSRLS runtime roles; immutable container digests.

## 14. Cloud Build CI/CD & Deployment Authority
- `.github/workflows/` contains `0` files; `npm run verify:cicd-authority` enforces Cloud Build sole authority.
- GitHub is strictly version control only.

## 15. Explicit Dry-Run Verification Guide
Run:
```bash
npm run dry-run:school-provisioning
```
Executes 4 disposable-tenant scenarios (shared E2E, dedicated Cloud SQL + PIAM E2E, deployment failure + checkpoint recovery, commercial pending guard) with zero live GCP/DB/email mutations. Output explicitly reports `executionMode: "DRY_RUN_SIMULATED"`, `realInfrastructureVerified: false`, and `productionDeploymentVerified: false`. Refuses execution if `PRODUCTION_LIVE_MUTATIONS=true`.

## 16. 7-Gate Production Readiness Evaluation & Unverified Live Prerequisites
Evaluated programmatically via `evaluateEndToEndProductionReadiness()` and `GET /api/v1/schools/provision/readiness/gates`.

**Honest Unverified Live GCP / External Prerequisites** (preventing a `PRODUCTION READY` claim until operator executes live Cloud Build commissioning):
1. Live Central Curriculum Server Supabase PG17 connectivity & RLS probe.
2. Live SCME dedicated Cloud SQL PG17 (`curriculum_scme`) commissioning.
3. Live dedicated standalone school Cloud SQL PG17 provisioning & customer GCP project verification.
4. Live published Price Book database records & production PSP settlement webhook verification.
5. Live Cloud Build → Artifact Registry (`@sha256:`) → Cloud Run deployment & custom domain TLS check.
6. Live SMTP/Resend administrator invitation email delivery & bounce webhook verification.
7. Live end-to-end operational commissioning of a real staging/production test school.
