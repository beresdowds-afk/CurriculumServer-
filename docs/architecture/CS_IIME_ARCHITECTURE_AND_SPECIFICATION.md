# CS-IIME Architecture, API Specification, IAM Register & Operational Readiness Assessment

> **Repository:** `beresdowds-afk/CurriculumServer-`  
> **Primary GCP Project:** `curious-subject-477114-e4` (Project Number `797788066041`)  
> **Primary Region:** `europe-west1`  
> **Architectural Principle:** Integrated extension of existing engines — zero duplicate orchestrators, migration runners, or IAM authorities.

---

## 1. Architecture & Non-Overlapping Ownership Boundaries

| Component | Authoritative Path | Exclusive Responsibility |
| :--- | :--- | :--- |
| **CFIPRE** | `server/cfipre/` | Feature discovery, canonical 15-feature manifest, compatibility, dependency graphs, readiness |
| **FeatureProvisioningOrchestrator** | `server/features/provisioningOrchestrator.ts` | Tenant feature provisioning plans, lifecycle state (`production.feature_provisioning_runs`), delegation to CS-IIME |
| **CS-IIME Engine** | `server/csiime/` + `server/gcpProvisioningEngine.ts` | Read-only discovery, reconciliation, deterministic immutable DAG planning, provider execution, independent verification, real-only rollback, leases, tamper-evident audit chain |
| **PostgreSQL Migration Engine** | `server/db/migrations.ts` | Single authoritative versioned SQL migration runner (`001`–`058`), advisory lock, checksum verification, `control_plane.schema_migrations` |
| **Script Intelligence Registry** | `server/cfipre/scriptExecutionRegistry.ts` | Explicit allowlist of all 15 repo `.sh` scripts, live SHA-256 verification, static source inspection, safe `execFile` dispatch, secret redaction |
| **Central IAM / PIAM** | `server/piamVerificationAdapter.ts` + `server/csiime/authorizationGovernance.ts` | Fail-closed PIAM verification, project authorization records, least-privilege IAM enforcement, destructive & new-project creation gates |

---

## 2. Provider Adapter Registry (`server/csiime/providerAdapters.ts`)

| Provider ID | Adapter Class | Supported Resource Types | Fail-Closed Behavior | Rollback Support |
| :--- | :--- | :--- | :--- | :--- |
| `gcp`, `gcs`, `cloud_sql`, `cloud_run`, `artifact_registry`, `pubsub` | `GcpRestInfrastructureAdapter` | `gcp_project`, `service_account`, `iam_binding`, `cloud_sql_instance`, `storage_bucket`, `cloud_run_service`, `cloud_run_job`, `artifact_registry_repository`, `pubsub_topic`, `secret_metadata` | Hardcoded `https://*.googleapis.com` URLs only (zero SSRF); returns `PROVIDER_UNAVAILABLE` without OAuth2 token; Secret Manager metadata-only (never accesses payloads) | Supported only on reversible resources; `gcp_project` & `cloud_sql_instance` report `ROLLBACK_UNSUPPORTED` |
| `postgresql` | `DatabaseMigrationCoordinationAdapter` | `postgresql_database`, `postgresql_schema` | Delegates strictly to `server/db/migrations.ts` + `CfipreMigrationOrchestrationService`; fails closed with `DATABASE_POOL_UNAVAILABLE` if unconfigured | `ROLLBACK_UNSUPPORTED` (forward-only SQL + PITR recovery) |
| `dns_registrar` | `DomainDnsExecutionAdapter` | `dns_record` | Wraps `server/domains/registrarAdapters.ts` + live `defaultDnsTxtResolver`; fails closed with `PROVIDER_UNAVAILABLE` when registrar credentials missing | `ROLLBACK_UNSUPPORTED` (manual zone update) |
| `shell_script` | `ShellScriptExecutionAdapter` | `script_target` | Delegates strictly to `CfipreScriptExecutionEngine`; rejects unregistered scripts, modified SHA-256, shell metacharacters, path traversal, and unapproved identities | `ROLLBACK_UNSUPPORTED` (script-specific forward recovery) |

---

## 3. Execution API Specification (`/api/v1/csiime/*`)

- **Authentication & Authorization:** Strictly `platform_administrator` (`super_admin`) verified server-side via `authorizationMiddleware.platformAdministrator()` + fail-closed caller guard. Unauthenticated requests receive `401 UNAUTHENTICATED`; ordinary school users receive `403 FORBIDDEN_PLATFORM_ADMIN_REQUIRED`.
- **Capability Registration:** Registered in `server/capabilities/productionCapabilityRegistry.ts` as `cs_iime_infrastructure_execution` (`tenantContext: 'control_plane_transaction'`).
- **Idempotency:** `POST /executions` and `POST /migrations/execute` require `Idempotency-Key` header or body `idempotencyKey`. Replays return the original execution record without re-executing mutations.
- **Error Codes:** `UNAUTHENTICATED` (401), `FORBIDDEN_PLATFORM_ADMIN_REQUIRED` (403), `PROJECT_NOT_AUTHORIZED` (403), `PROJECT_AUTHORIZATION_EXPIRED` (403), `PROJECT_AUTHORIZATION_REVOKED` (403), `CROSS_TENANT_RESOURCE_FORBIDDEN` (403), `PIAM_APPROVAL_REQUIRED` (403), `PIAM_VERIFICATION_FAILED` (403), `FORBIDDEN_BROAD_IAM_ROLE` (403), `DESTRUCTIVE_OPERATION_BLOCKED` (403/409), `CIRCULAR_DEPENDENCY` (400), `IMMUTABLE_PLAN_VIOLATION` (409), `LEASE_CONFLICT` (409), `RECONCILIATION_REQUIRED_BEFORE_RETRY` (409), `MAX_RETRIES_EXCEEDED` (409).

| Category | Endpoints |
| :--- | :--- |
| Discovery & Inventory | `POST /discovery`, `GET /inventory`, `POST /reconcile` |
| Script Intelligence | `GET /scripts`, `GET /scripts/:scriptId`, `GET /scripts/:scriptId/analysis`, `POST /scripts/:scriptId/validate` |
| Execution Planning | `POST /plans`, `GET /plans/:planId`, `POST /plans/:planId/validate`, `POST /plans/:planId/approve`, `POST /plans/:planId/cancel` |
| Execution Lifecycle | `POST /executions`, `GET /executions/:executionId`, `GET /executions/:executionId/steps`, `POST /executions/:executionId/retry`, `POST /executions/:executionId/reconcile`, `POST /executions/:executionId/rollback`, `POST /executions/:executionId/cancel` |
| Verification & Audit | `POST /executions/:executionId/verify`, `GET /executions/:executionId/evidence`, `GET /audit-events` |
| Migration Coordination | `GET /migrations/status`, `POST /migrations/plan`, `POST /migrations/execute` |
| Authorizations & IAM | `GET /project-authorizations`, `POST /project-authorizations`, `POST /project-authorizations/:authorizationId/revoke`, `GET /iam-changes`, `POST /iam-changes` |

---

## 4. Database Ledger & Inventory Schema (Migration 058)

`src/db/migrations/058_cs_iime_execution_ledger_and_inventory.sql` adds 8 strictly additive `control_plane.*` tables with Forced Row-Level Security (`cs_iime_control_plane_only`) and immutability triggers (`trg_cs_iime_immutable_plan`, `trg_cs_iime_audit_immutable`):

1. `control_plane.cs_iime_project_authorizations`
2. `control_plane.cs_iime_execution_plans`
3. `control_plane.cs_iime_execution_runs`
4. `control_plane.cs_iime_execution_steps`
5. `control_plane.cs_iime_execution_leases`
6. `control_plane.cs_iime_resource_inventory`
7. `control_plane.cs_iime_iam_change_register`
8. `control_plane.cs_iime_audit_events`

---

## 5. GitHub Actions, WIF & IAM Change Register Governance

- **Authentication:** All deployment workflows authenticate via GitHub OIDC Workload Identity Federation (`projects/797788066041/locations/global/workloadIdentityPools/github-actions-pool/providers/github-actions-provider`). Zero static service-account JSON keys exist in the repository.
- **Workflow Fixes Applied:**
  - `.github/workflows/deploy-curriculum-flow.yml` & `.github/workflows/deploy-curriculum-server.yml`: Fixed broken YAML indentation, added Docker build/push to Artifact Registry prior to Cloud Run deployment, moved verification probes after deployment, added `environment: production` and `main`-branch guards.
  - `.github/workflows/provision-postgresql-databases.yml`: Removed unapproved automatic live production apply on `push`; live production execution now requires `workflow_dispatch` on `main`, protected `provisioning-production` GitHub Environment, and a verified `piam_approval_reference` when `dry_run=false`.
  - `.github/workflows/piam-human-in-the-loop.yml`: Aligned `curriculum_runtime` schema grants with `ci.yml` (`school_finance`, `billing`).
- **IAM Least-Privilege Policy:** `FORBIDDEN_BROAD_IAM_ROLES` (`roles/owner`, `roles/editor`, `roles/iam.securityAdmin`, `roles/resourcemanager.organizationAdmin`, `roles/billing.admin`) are rejected both in the Execution Planner and the IAM Change Register.

---

## 6. Failure Recovery & Reconciliation Runbook

1. **Provider Timeout / Ambiguous Outcome (`RECONCILIATION_REQUIRED`):** CS-IIME blocks blind retries (`RECONCILIATION_REQUIRED_BEFORE_RETRY`). Invoke `POST /api/v1/csiime/executions/:executionId/reconcile` to inspect live provider state before deciding whether to mark `COMPLETED` or retry (`RETRY_PENDING`).
2. **Independent Verification Failure (`INDEPENDENT_VERIFICATION_FAILED`):** Provider acceptance never marks a step `COMPLETED` and never allows `FeatureProvisioningOrchestrator` to transition to `ACTIVATE`. Inspect `GET /api/v1/csiime/executions/:executionId/evidence`, fix configuration drift, and re-verify or retry.
3. **Irreversible Operation Rollback (`ROLLBACK_UNSUPPORTED`):** Database migrations, Cloud SQL instances, GCP projects, and DNS changes are never destructively auto-dropped. Follow the step's `forwardRecoveryProcedure` (additive forward SQL migration or Cloud SQL PITR restore).
4. **Lease Conflict (`LEASE_CONFLICT`):** Wait for the active conflicting execution to complete or expire its durable TTL lease in `control_plane.cs_iime_execution_leases`.

---

## 7. Honest Production Readiness Assessment

| Component | Implementation Status | Verified in Automated Tests | Verified Against Real Staging Infrastructure (`curious-subject-477114-e4`) | Production Approved |
| :--- | :--- | :--- | :--- | :--- |
| CS-IIME Shared Contracts (`packages/shared-types/src/csiime.ts`) | **Implemented** | **Yes** | N/A (code contract) | Pending staging verification |
| Migration 058 (`058_cs_iime_execution_ledger_and_inventory.sql`) | **Implemented** | **Yes** (discovery & checksum ordering) | **No — Unverified in sandbox** (no live Cloud SQL access) | Pending staging apply & verification |
| Script Intelligence Registry (15/15 `.sh` scripts + static analyzer) | **Implemented** | **Yes** | **No — Unverified against live GCP** | Pending staging verification |
| CS-IIME Planner, Governance, Leases, Audit Chain & Execution Engine | **Implemented** | **Yes** (`server/csiime/csiimeAcceptance.test.ts`) | **No — Unverified against live GCP** | Pending staging verification |
| `GcpRestInfrastructureAdapter` (fail-closed GCP REST APIs) | **Implemented** | **Yes** (fail-closed & contract tests) | **No — Unverified against live GCP project `curious-subject-477114-e4`** | **No — Requires live staging smoke test** |
| `DatabaseMigrationCoordinationAdapter` (`server/db/migrations.ts`) | **Implemented** | **Yes** | **No — Unverified against live Cloud SQL** | Pending staging apply |
| `FeatureProvisioningOrchestrator` & `GCPProvisioningOrchestrationEngine` Integration | **Implemented** | **Yes** | **No — Unverified against live GCP** | Pending staging verification |
| `/api/v1/csiime/*` REST API & Capability Registration | **Implemented** | **Yes** (RBAC & capability gate tests) | **No — Unverified in live Cloud Run** | Pending staging deployment |
| Cloud Run YAMLs & GitHub Actions Workflows | **Implemented** | Static syntax validation | **No — Unverified in live GitHub Actions / Cloud Run** | Pending GitHub Environment & WIF rollout |
