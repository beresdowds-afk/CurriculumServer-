# Phase 4.8 — End-to-End Acceptance Report, Infrastructure Assessments & 72-Hour Soak Plan

**Project:** Curriculum Server (`beresdowds-afk/CurriculumServer-`)  
**Target GCP Project:** `curious-subject-477114-e4` (`797788066041`, `europe-west1`)  
**Overall Operational Readiness Verdict:** **`NOT READY` (Repository architecture & mocked acceptance verified; live GCP execution, prerequisite build contracts, SCME commissioning, private backend probe path, and 72-hour soak remain `BLOCKED` / `PENDING`).**

---

## 1. End-to-End Positive & Negative Lifecycle Acceptance

### 1.1 Positive End-to-End Scenario (13-Step Lifecycle)
- **Mocked Repository Acceptance (`server/verification/stage4OperationalAcceptance.test.ts` — `Stage 4.5 / 4.7 / 4.8`):** **PASS (Mocked)**
  1. Valid infrastructure request submitted with canonical `idempotencyKey`.
  2. CS-IIME discovers current environment via read-only `GET` inspection.
  3. CS-IIME generates deterministic infrastructure plan & SHA-256 `planIntegrityHash`.
  4. PIAM independently verifies authorization & human approval bound to exact plan hash and target resource.
  5. Shell Script Governance verifies execution artefact SHA-256 (or immutable capability spec).
  6. CS-IIME submits bound execution request to Cloud Build (`SUBMITTED`, build ID captured).
  7. Cloud Build executes operation and completes -> transitions ONLY to `EXECUTED` (`verificationStatus: PENDING`).
  8. Mocked GCP reflects approved bucket state (UBLA, PAP=`enforced`, versioning, `europe-west1`).
  9. CS-IIME independently reads back resource state via GCP REST `GET`.
  10. Provisioning Job execution remains `BLOCKED` on missing standalone Job container contracts (Section 12).
  11. Reconciliation confirms desired, approved, executed, and observed states match (`VERIFIED -> COMPLETED`).
  12. Tamper-evident execution ledger records `auditReference` and full state history.
  13. Service reports final verified status.
- **Live Integrated GCP Execution:** **`BLOCKED`** — No `gcloud`, no GCP credentials, no live external PIAM endpoint, and no live-mutation approval exist inside this AI Studio container.

### 1.2 Negative End-to-End Scenario (Revoked / Expired Approval)
- **Mocked Repository Acceptance (`Stage 4.5 / 4.7 / 4.8`):** **PASS (Mocked)**
  - Revoked approval (`piam-revoked-neg-e2e`) returns `executionStatus: 'REJECTED'`.
  - Cloud Build `runTrigger()` call count = **0**.
  - Infrastructure mutation count = **0**.
  - Tamper-evident ledger records failed PIAM authorization event; PIAM remains authoritative.
- **Live GCP Negative Execution:** **`BLOCKED`** (requires live GCP & PIAM access).

---

## 2. Unified Backend Private Connectivity Assessment (Section 15)

### 2.1 Current Repository State
- `deploy/cloud-run/unified-backend-service.yaml` strictly preserves `run.googleapis.com/ingress: internal` (verified by `Stage 4.5 / 4.7 / 4.8`). Ingress was **never** weakened to `all`.
- `deploy/cloud-build/deploy-unified-backend.cloudbuild.yaml` (lines 429–431) explicitly notes that live post-deployment HTTP probes require a private Cloud Build worker pool or authorized VPC-connected verification runner.
- **Current Gap:** Neither `unified-backend-service.yaml` nor any repository Cloud Build file currently binds an existing Serverless VPC Access connector, Direct VPC egress subnet, or Cloud Build private worker pool, and live GCP VPC inspection is `BLOCKED` by permissions in AI Studio. Per Section 15, **no new VPC, subnet, connector, or private worker pool was created**.

### 2.2 Proposed Private Connectivity Architecture & Implementation Plan (Requires Approval)
1. **Read-Only Live Inspection First:** Query `gcloud compute networks list`, `gcloud compute networks subnets list --region=europe-west1`, `gcloud compute networks vpc-access connectors list --region=europe-west1`, and `gcloud builds worker-pools list --region=europe-west1` in `curious-subject-477114-e4` to adopt any existing approved VPC resources.
2. **Network Architecture & CIDR Allocation (if none exist):**
   - Reuse existing project VPC or approved private VPC in `europe-west1`.
   - Direct VPC Egress subnet (preferred over legacy VPC Access connector for Cloud Run): dedicated `/26` subnet (e.g. `10.164.10.0/26`, 64 IPs) with Private Google Access enabled for `curriculum-server` & `curriculum-flow` frontends invoking `unified-backend`.
   - Cloud Build Private Worker Pool (`europe-west1`): peered private service access range `/24` (e.g. `10.164.20.0/24`) with `egressOption: NO_PUBLIC_EGRESS` or controlled Cloud NAT, enabling post-deploy builds to reach internal-ingress `unified-backend` over Private Google Access / Internal Load Balancer.
3. **Required IAM Permissions (Least Privilege):**
   - `cs-frontend-runtime`, `cf-frontend-runtime`, and `curriculum-ci-deployer`: `roles/run.invoker` scoped exclusively to `unified-backend` (invoking with Google OIDC identity tokens).
   - `curriculum-infra-provisioner` (JIT time-bounded only): `compute.subnetworks.create`, `servicenetworking.services.addPeering`, `cloudbuild.workerpools.create` under PIAM + human approval.
4. **Estimated Resource Requirements:** Direct VPC egress incurs zero idle VM cost (compared to 2x `e2-micro` for a Serverless VPC Access connector); Cloud Build Private Worker Pool (`e2-medium` / `e2-standard-4`) billed per active build minute only.
5. **Authenticated Private Health Probe Procedure:** Obtain Google OIDC identity token (`gcloud auth print-identity-token --audiences=<UNIFIED_BACKEND_URL>`) from within the approved private worker pool and probe `/healthz` and `/api/health` with `Authorization: Bearer <OIDC_TOKEN>`, verifying `x-curriculum-service: unified-backend` and `mode: api_only`.

---

## 3. Pub/Sub Actual-Usage Assessment (Section 16)

Repository-wide inspection (`grep` across `server/`, `apps/`, `deploy/`, `scripts/`) established the exact factual status of Pub/Sub:
- **Infrastructure Scripts & CS-IIME Adapters:** `deploy/provision-curriculum-gcp-foundation.sh` defines two Campus Logistics topics (`curriculum-bus-telemetry`, `curriculum-geofence-events`) and explicitly logs (lines 774–776, 898–899): *"No backend event-consumer endpoints are implemented and verified yet. Therefore, do not create subscriptions that would retry against absent handlers."* CS-IIME also includes a generic `GcpPubSubTopicResourceAdapter` (`server/csiime/gcpResourceAdapters.ts`) for governed topic management if/when approved.
- **Application Code (`server/` excluding `csiime/`, `apps/`):** **Zero** `@google-cloud/pubsub` publishers, **zero** Pub/Sub subscriber HTTP/pull handlers, and **zero** Cloud Workflows replacement by Pub/Sub exist in the application runtime.
- **Stage 4 Determination (Section 16):** Pub/Sub is **`NOT APPLICABLE`** for Stage 4 infrastructure provisioning, Cloud Workflows orchestration, and current production application flows. No Pub/Sub topics or subscriptions were created. When Campus Logistics publishers and authenticated subscribers are implemented in a future feature stage, full delivery, deduplication, ACK/retry, DLQ, correlation, and sensitive-data exclusion testing will apply.

---

## 4. Database Acceptance Summary (Section 17)

| Database Architecture Requirement | Observed Repository State | Acceptance Status |
| :--- | :--- | :--- |
| **Central Curriculum Server DB on Supabase PostgreSQL** | Preserved (`DATABASE_PROVIDER=supabase_postgres`, `DATABASE_POOL_MODE=supavisor_transaction`, `PGSSLMODE=verify-full` in `deploy/cloud-run/unified-backend-service.yaml`). Not moved to Cloud SQL. | **PASS (Repository Config)** |
| **Rentmaikar DB on Supabase** | Preserved untouched; no migration to Cloud SQL introduced. | **PASS (Repository Config)** |
| **SCME Database Arrangement** | **Architectural Discrepancy Flagged:** Stage 4 Section 17 states *"Supabase unless separately approved"*, whereas `deploy/cloud-run/curriculum-scme-service.yaml` and `server/scme/scmeCommissioningGate.ts` currently mandate dedicated Cloud SQL (`curriculum_scme`, zero Supabase fallback). Preserved untouched pending explicit governance confirmation before SCME commissioning. | **`BLOCKED` (Pre-Commissioning Governance Confirmation)** |
| **Customer-Owned Standalone School DBs** | Approved GCP Cloud SQL arrangements preserved (`gcp.cloudsql.standalone_school.provision`, `prohibitsCentralSupabaseReplacement: true`). | **PASS (Repository Config)** |
| **Migrations `001–087+` & Checksum History** | Completely untouched. `npm run test:migrations:static` passed cleanly (`001–090`, forced RLS, published-version immutability trigger, `supabaseCompatible: true`). | **PASS (Static)** |
| **Live PostgreSQL 17 Runtime Compatibility & RLS Execution** | Verified statically and defined in `validation.cloudbuild.yaml` Steps 5–6 (`postgres:17-alpine`, `pgcrypto_hmac_available()`, non-owner `curriculum_runtime` with `NOBYPASSRLS`). Cannot execute live PG17 container in AI Studio because `docker` and `psql` are absent. | **`BLOCKED` (No Docker / Live PG17 in Sandbox)** |

---

## 5. Executed Validation Commands & Exact Results (Section 21)

| Validation Command | Scope | Exact Result | Notes / Failure Classification |
| :--- | :--- | :--- | :--- |
| `npm run verify:cicd-authority` | GitHub Actions retirement & Cloud Build sole authority | **PASS** (exit 0) | 0 `.github/workflows` files; all 14 CI/CD authority checks passed. |
| `bash scripts/governance/shell-script-governance.sh check --baseline scripts/governance/reviewed-script-baseline.json` | 18-script static inventory & SHA-256 baseline | **PASS** (exit 0) | 18/18 classified, 0 unclassified, 0 drifted. |
| `npm run test:migrations:static` | Static SQL migration discovery, checksum & RLS checks | **PASS** (exit 0) | Migrations `001–090` verified, `forcedRls: true`, `supabaseCompatible: true`. |
| `node --test scripts/piam-governance/*.test.mjs` | PIAM governance CLI & Cloud Build preflight | **PASS** (`5/5`) | 0 failures. |
| `npx tsx --test server/verification/stage4OperationalAcceptance.test.ts` | Stage 4 consolidated operational acceptance | **PASS** (`5/5`) | All mocked Phases 4.2–4.8 acceptance assertions pass. |
| `npx tsx --test server/verification/stage4OperationalAcceptance.test.ts server/verification/githubActionsRetirementGovernance.test.ts server/verification/cloudBuildDeploymentPipeline.test.ts server/csiime/gcpInfrastructureExecution.test.ts server/csiime/shellScriptGovernance.test.ts server/csiime/csiimeAcceptance.test.ts server/csiime/csiimePriority1Execution.test.ts` | Stage 4 + Verification + Core CS-IIME suites | **PASS** (`55/55`) | 0 failures. |
| `npx tsx --test server/csiime/*.test.ts` | Complete CS-IIME test suite (all 10 files) | **PASS** (`84/84`) | 0 failures. |
| `npx tsx --test server/scme/*.test.ts` | SCME security, commissioning gate & persistence | **PASS** (`63/63`) | 0 failures. |
| `npm run test:separation` | Siamese frontend separation invariants | **PASS** (`22/22`) | 0 failures. |
| `npx tsx --test server/p3SecurityIntegrity.test.ts server/releasePipelineGovernance.test.ts server/stage5ProductionAcceptance.test.ts` | Security integrity, release governance & Stage 5 gates | **PASS** (`29/29`) | 0 failures. |
| `npx tsx --test server/provisioning/*.test.ts` | Customer/school provisioning suites | **86 PASS / 1 FAIL** | **Existing defect (not Stage 4 regression):** `Scenario 46` in `server/provisioning/fiveSuitesProvisioningAcceptance.test.ts:949` hard-codes expected migration count `89` while `90` migrations (`001–090`) exist on disk. Test intentionally preserved untouched per Section 21. |
| `npm run lint:eslint` | ESLint static analysis | **PASS** (exit 0) | 0 errors, 0 warnings. |
| `npm run test:gcp:live-plan` | Live GCP acceptance harness safety gate | **PASS (Not Executed)** | Safely reported `NOT_EXECUTED_BLOCKED_BY_BILLING_OR_AUTHORIZATION` with 0 network calls. |
| Docker builds (`apps/*/Dockerfile`) & Live PG17 (`npm run test:postgres:acceptance`) | Container & live DB execution | **`BLOCKED`** | **Environment limitation:** `docker` and `psql` binaries are unavailable in AI Studio sandbox. |

---

## 6. 72-Hour Soak Test Monitoring Configuration & Observation Plan (`PENDING`)

> **Honest Status Statement (Section 14):** The 72-hour soak test has **not started** and cannot execute inside a single unauthenticated AI Studio session. Zero elapsed-time soak results are reported. Status is strictly **`PENDING`**.

### 6.1 Preconditions to Start 72-Hour Soak Window
1. Complete Phase 4.5 live GCP execution acceptance and independent verification in `curious-subject-477114-e4` (`europe-west1`).
2. Confirm billing active, live Cloud Build triggers created, and authorized Cloud Monitoring / Cloud Logging sinks active.

### 6.2 Required 11 Monitoring Signals, Alert Thresholds & Log Queries

| # | Monitored Signal (Section 14) | GCP Cloud Logging / Monitoring Query or Metric | Alert / Failure Criterion |
| :-: | :--- | :--- | :--- |
| 1 | Build success & failure | `resource.type="build" AND resource.labels.project_id="curious-subject-477114-e4"` | Any unexpected failure on `main` validation or unauthorized trigger execution |
| 2 | Cloud Run service health | `run.googleapis.com/request_count` (`response_code_class="5xx"`), `container/startup_latencies`, `/healthz` uptime checks | 5xx rate > 0.5% over 5m or failed readiness probes |
| 3 | Cloud Run Job execution results | `resource.type="cloud_run_job"` (`severity>=ERROR` or failed task executions) | Any unhandled Job crash or silent unverified completion |
| 4 | CS-IIME decision & execution records | `jsonPayload.component="cs-iime"` + tamper-evident ledger chain verification query | Any broken audit hash chain or `EXECUTED` record stuck > 15m without reconciliation |
| 5 | PIAM authorisation failures | `jsonPayload.action=~"PIAM_.*" AND jsonPayload.outcome="blocked"` | Spike in `PIAM_UNAVAILABLE` or unauthorized bypass attempts |
| 6 | Duplicate execution attempts | `jsonPayload.code="DUPLICATE_EXECUTION_REQUEST"` | Alert on unexpected replay loops; confirm HTTP 409 rejection with 0 double-mutations |
| 7 | IAM changes | `protoPayload.serviceName="iam.googleapis.com" OR protoPayload.methodName=~"SetIamPolicy"` | Any IAM mutation outside approved CS-IIME + Cloud Build change window |
| 8 | Secret-access failures | `protoPayload.serviceName="secretmanager.googleapis.com" AND status.code!=0` | Any `PERMISSION_DENIED` on `scme-runtime` or unauthorized secret payload access attempt by non-SCME identity |
| 9 | Database connectivity | Supabase Supavisor pool saturation, `PG_POOL_MAX` utilization, Cloud SQL connection count (`curriculum_scme` <= 18) | Connection errors, `idle_in_transaction` leaks, or pool > 80% for 5m |
| 10 | Infrastructure drift | Scheduled read-only CS-IIME reconciliation (`NON_COMPLIANT`, `ORPHANED`, `OWNERSHIP_UNCERTAIN`) | Any unapproved drift event (alert only; zero auto-remediation) |
| 11 | Dead-letter / failed event processing | Cloud Tasks queue `curriculum-logistics-tasks` retry/DLQ metrics (`cloudtasks.googleapis.com`) & SCME durable outbox failure count | Any stuck outbox/task items exceeding retry threshold |

### 6.3 Observation Cadence & Exit Criteria
- **T+0h:** Record baseline revision names, image `@sha256:` digests, DB migration version, and CS-IIME inventory snapshot.
- **T+6h, T+24h, T+48h, T+72h:** Run read-only CS-IIME reconciliation, ledger hash-chain verification, and review all 11 monitoring signals.
- **Pass Criteria:** Zero unauthorized mutations, zero secret leakage in logs/ledgers, zero unrecovered service outages, zero broken audit hash chains, and 100% honest drift/failure classification across 72 continuous hours.
