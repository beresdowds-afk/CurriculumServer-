# Priority 3 Production Security & Operational Integrity Remediation

- **Repository**: `beresdowds-afk/CurriculumServer-`
- **GCP Project**: `curious-subject-477114-e4` (Project Number `797788066041`)
- **Region**: `europe-west1`
- **Priority**: P3 — Production Security, Identity Governance & Operational Integrity

---

## 1. Root-Cause Audit & Workstream Remediation Summary

### P3.1 — PIAM Connectivity, Deterministic Scope Binding & Cross-Replica Replay Protection
- **Root Causes Identified**:
  1. `CsIimeAuthorizationGovernance.verifyPrivilegedPiamApproval` previously built ephemeral `issuedAt`/`expiresAt` timestamps using `new Date().toISOString()`, making `contractHash` non-deterministic across retries or replicas.
  2. Approval consumption relied solely on remote PIAM enforcement without a durable local single-use consumption barrier, allowing potential cross-replica replay if a remote PIAM endpoint misbehaved or lagged.
  3. `PiamApprovalStatus` lacked explicit `'cancelled'` handling and deterministic `operationScopeHash` validation across plan steps.
- **Remediation Implemented**:
  - Added forward-only migration `src/db/migrations/063_p3_persistent_sync_and_piam_consumption.sql` creating `control_plane.piam_approval_consumptions` (`approval_id` primary key, `ENABLE + FORCE ROW LEVEL SECURITY` bound to `production.is_verified_control_plane_context()`).
  - Updated `server/piamVerificationAdapter.ts` with `'cancelled'` status enforcement, `operationScopeHash` payload/assertion binding, `PiamApprovalConsumptionStore`, `InMemoryPiamApprovalConsumptionStore`, `PostgresPiamApprovalConsumptionStore` (`INSERT ... ON CONFLICT (approval_id) DO NOTHING`), and `authenticated` + `checkedAt` health telemetry.
  - Updated `server/csiime/authorizationGovernance.ts` with `computePlanOperationScopeHash(plan)`, deterministic `issuedAt`/`expiresAt`, `enforceServerSideApprovalConsumption(...)` raising `PIAM_APPROVAL_REPLAY_DETECTED` (HTTP 409), and audit ledger events (`piam.approval.consumed`, `piam.approval.replay_blocked`).
  - Wired `PostgresPiamApprovalConsumptionStore(pool)` in `server/csiime/routes.ts` whenever PostgreSQL is configured.

### P3.2 — Workload Identity Federation (WIF), Deployer Least-Privilege & Protected GitHub Environments
- **Root Causes Identified**:
  - Live GCP WIF pool/provider condition, deployer IAM bindings, and GitHub Environment protection rules lacked automated policy validation and machine-readable compliance auditing.
- **Remediation Implemented**:
  - Created `server/security/identityAndWifGovernance.ts` implementing `validateWifProviderPolicy()`, `validateDeployerIamPolicy()`, and `auditRepositoryIdentityAndWorkflowCompliance()`.
  - Enforces exact repository `attributeCondition` (`assertion.repository == 'beresdowds-afk/CurriculumServer-'`), rejects empty/OR/wildcard conditions, rejects static user-managed keys, forbids broad project roles (`roles/owner`, `roles/editor`, `roles/iam.securityAdmin`, `roles/resourcemanager.organizationAdmin`, `roles/resourcemanager.projectIamAdmin`, `roles/billing.admin`), and verifies deployer-vs-runtime separation.
  - Confirmed all deployment workflows (`.github/workflows/deploy-curriculum-server.yml`, `deploy-curriculum-flow.yml`, `deploy-unified-backend.yml`, `csiime-governed-execution.yml`) use 40-char SHA-pinned actions, keyless WIF, protected GitHub environments, and immutable `@sha256:` image digests.

### P3.3 — Service Account Identity Reconciliation
- **Root Causes Identified**:
  - `deploy/cloud-run/curriculum-server-service.yaml` referenced drifted `curriculum-server-runtime` instead of live `vertex-express`, and `deploy/cloud-run/curriculum-flow-service.yaml` referenced drifted `curriculum-flow-runtime` instead of live `cf-frontend-runtime`. Both manifests plus `curriculum-payment-provider-provisioner-job.yaml` also carried mutable `:IMAGE_TAG` placeholders.
- **Remediation Implemented**:
  - Reconciled all Cloud Run manifests to match established live runtime identities (`vertex-express` for `curriculum-server`, `cf-frontend-runtime` for `curriculum-flow`, `backend-runtime` for `unified-backend`, `payment-provider-provisioner-runtime` for the provisioner job) and replaced `:IMAGE_TAG` with `@sha256:REPLACE_WITH_IMMUTABLE_DIGEST`.
  - Documented `vertex-express` vs `cs-frontend-runtime` explicitly in `docs/security/P3_IDENTITY_RECONCILIATION.md` without deleting or modifying `vertex-express`.
  - **Governing Policy Note**: That historical P3.3 manifest reconciliation does **not** establish `vertex-express@curious-subject-477114-e4.iam.gserviceaccount.com` as a permanent runtime identity. Under the governing policy (`docs/security/P3_IDENTITY_RECONCILIATION.md`, `docs/infrastructure/IAM_PERMISSION_MATRIX.md`), Vertex Express is designated for controlled eventual deprecation via progressive migration to purpose-specific service accounts while keeping existing known dependencies — including at least one known impersonation service — operational until separately approved migrations and retirement approval complete.

### P3.4 — Database Migration Checksum Integrity & Migration 060 Verification
- **Root Causes Identified**:
  - `server/db/migrations.ts` and `server/db/readiness.ts` did not provide a read-only checksum integrity audit or explicit Migration 060 (`060_cs_tame_traffic_governance.sql`) status classification.
- **Remediation Implemented**:
  - Added `inspectLocalMigrationFiles()` and read-only `inspectMigrationIntegrity()` to `server/db/migrations.ts` — strictly non-mutating (never rewrites historical checksums or modifies migrations `001`–`062`).
  - Classifies Migration 060 into one of: `not_present` | `present_not_applied` | `applied_checksum_mismatch` | `applied_verified` | `blocked_by_earlier_migration`.
  - Updated `server/db/readiness.ts` to check all 7 `control_plane.cs_tame_*` tables created by Migration 060 and report distinct readiness errors (`migration_checksum_mismatch`, `migration_060_not_applied`).

### P3.5 — Complete Frontend-to-Backend Routing & Durable Authenticated Sync
- **Root Causes Identified**:
  - `apps/curriculum-server/server.ts`, `apps/curriculum-flow/server.ts`, and `server.ts` contained unauthenticated no-op sync stubs returning synthetic `200 OK` without persisting data.
  - Standalone frontends did not proxy `/api/*` requests to `UNIFIED_BACKEND_URL`.
- **Remediation Implemented**:
  - Created `server/security/frontendBackendProxy.ts` with strict URL validation (blocks cloud metadata IPs, embedded credentials, and non-HTTPS production upstreams), header preservation (`Authorization`, `X-Tenant-ID`, `X-Application-Instance-ID`, `Idempotency-Key`, `X-Correlation-ID`), and bounded timeouts.
  - Wired the reverse proxy into `apps/curriculum-server/server.ts` and `apps/curriculum-flow/server.ts`; `/api/v1/identity` stays local, while unconfigured `POST /api/v1/sync/push` and `GET /api/v1/sync/poll` fail closed with `503 BACKEND_UPSTREAM_UNCONFIGURED`.
  - Created `server/sync/persistentSyncService.ts` backed by Migration 063 (`production.pwa_sync_mutations`, `production.pwa_sync_checkpoints` with `FORCE ROW LEVEL SECURITY`) providing authenticated, tenant-scoped, idempotent, conflict-detecting durable sync.
  - Updated `server.ts` `/api/v1/sync/*` endpoints to require verified Bearer tokens, reject cross-tenant `X-Tenant-ID` spoofing (`403 SYNC_CROSS_TENANT_FORBIDDEN`), and persist via `PersistentSyncService`.
  - Updated `src/services/pwaSyncService.ts` to transmit Bearer auth tokens and only clear the local offline mutation queue when the server confirms `persistenceMode === 'postgresql'`.

### P3.6 — Strict Allowlist CORS, Health Endpoint Separation & Truthful 15-Check Readiness
- **Root Causes Identified**:
  - `server.ts` previously reflected any incoming request `Origin` header directly into `Access-Control-Allow-Origin` alongside `Access-Control-Allow-Credentials: true`.
  - Liveness and readiness probes were conflated, and no machine-readable 15-check P3 readiness evaluator existed.
- **Remediation Implemented**:
  - Created `server/security/corsPolicy.ts` enforcing a strict allowlist (`https://curriculumserver.com.ng`, `https://www.curriculumserver.com.ng`, `https://curriculumflow.com.ng`, `https://www.curriculumflow.com.ng`, verified `*.curriculumflow.com.ng` tenant subdomains, validated `CORS_ALLOWED_ORIGINS`), emitting `Vary: Origin`, and returning `403 CORS_ORIGIN_FORBIDDEN` for disallowed origins without reflecting `Access-Control-Allow-Origin`.
  - Separated liveness (`/healthz`, `/livez`), readiness (`/readyz`, `/api/v1/readyz`), and dependency health (`/api/v1/health/dependencies`) endpoints.
  - Created `server/security/p3ProductionReadiness.ts`, CLI `scripts/verify-p3-production-readiness.ts`, and super-admin route `GET /api/v1/server/admin/readiness/p3`.

---

## 2. Live Operator Verification Commands (Required Outside Sandbox)

Because this engineering sandbox does not have live GCP credentials, `gcloud`/`gh`/`psql` CLIs, or network access to production Cloud SQL/PIAM, operators MUST run the following read-only verification commands against `curious-subject-477114-e4` before final sign-off:

```bash
# 1. Verify WIF pool & provider attributeCondition
gcloud iam workload-identity-pools providers describe github-actions-provider \
  --project=curious-subject-477114-e4 \
  --location=global \
  --workload-identity-pool=github-actions-pool \
  --format=json

# 2. Verify deployer SA keys (must be 0 user-managed keys) and IAM bindings
gcloud iam service-accounts keys list \
  --project=curious-subject-477114-e4 \
  --iam-account=curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com \
  --managed-by=user

gcloud projects get-iam-policy curious-subject-477114-e4 \
  --flatten="bindings[].members" \
  --filter="bindings.members:curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com" \
  --format="table(bindings.role)"

# 3. Verify live Cloud Run service accounts & UNIFIED_BACKEND_URL env var
for svc in curriculum-server curriculum-flow unified-backend; do
  gcloud run services describe "$svc" \
    --project=curious-subject-477114-e4 \
    --region=europe-west1 \
    --format="value(metadata.name,spec.template.spec.serviceAccountName,spec.template.spec.containers[0].image)"
done

# 4. Run non-mutating migration integrity + P3 readiness report against production PostgreSQL
npx tsx scripts/verify-p3-production-readiness.ts --json
```
