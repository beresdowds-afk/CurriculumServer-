# Priority 3 — Production Service Account Identity Reconciliation & WIF Governance

- **GCP Project**: `curious-subject-477114-e4` (Project Number: `797788066041`)
- **Region**: `europe-west1`
- **Repository**: `beresdowds-afk/CurriculumServer-`
- **Source of Truth in Code**: `server/security/identityAndWifGovernance.ts`

---

## 1. Authoritative Production Identity Ownership Matrix

Every active production workload in `curious-subject-477114-e4` has a strictly scoped service account. No CI deployer identity is ever attached as a Cloud Run runtime identity, and neither frontend runtime is permitted AI, database, secret, deployment, or infrastructure permissions.

| Service Account | Category | Status | Owned Workload | Canonical Manifest | Canonical Cloud Build Pipeline | Policy & Boundary |
|---|---|---|---|---|---|---|
| `cs-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | Frontend Runtime | **Active Canonical (Repo Migrated; Live Cutover Pending)** | Cloud Run service `curriculum-server` (`https://curriculumserver.com.ng`) | `deploy/cloud-run/curriculum-server-service.yaml` | `deploy/cloud-build/deploy-curriculum-server.cloudbuild.yaml` | **PROTECTED** — strictly `roles/logging.logWriter` and `roles/monitoring.metricWriter` only; zero DB/AI/secret/deploy roles |
| `cf-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | Frontend Runtime | Active | Cloud Run service `curriculum-flow` (`https://curriculumflow.com.ng` & `*.curriculumflow.com.ng`) | `deploy/cloud-run/curriculum-flow-service.yaml` | `deploy/cloud-build/deploy-curriculum-flow.cloudbuild.yaml` | **PROTECTED** — strictly `roles/logging.logWriter` and `roles/monitoring.metricWriter` only; zero DB/AI/secret/deploy roles |
| `backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | Backend Runtime | Active | Cloud Run service `unified-backend` (API, PostgreSQL RLS runtime, Secret Manager, ADC source identity for Vertex AI impersonation) | `deploy/cloud-run/unified-backend-service.yaml` | `deploy/cloud-build/deploy-unified-backend.cloudbuild.yaml` | **PROTECTED** — Supabase PostgreSQL (primary shared DB) / retained standalone Cloud SQL (only where approved) & Secret Manager runtime; ADC source identity impersonating `ais-gemini-key-...` via existing `roles/iam.serviceAccountTokenCreator` (no direct `roles/aiplatform.user`) |
| `curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com` | Cloud Build Deployer & Execution SA | Active | Authoritative Google Cloud Build application deploys, CS-IIME governed Path B/C workers, and PostgreSQL provisioning | N/A (never a runtime SA) | `deploy/cloud-build/deploy-*.cloudbuild.yaml`, `deploy/cloud-build/csiime-*.cloudbuild.yaml`, `deploy/cloud-build/provision-postgresql-databases.cloudbuild.yaml` | **PROTECTED** — native Google Cloud Build execution identity; `roles/iam.serviceAccountUser` scoped to `{cs-frontend-runtime, cf-frontend-runtime, backend-runtime, scme-runtime}`; zero static keys; legacy GitHub Actions WIF binding retired pending live cleanup |
| `scme-build-validator@curious-subject-477114-e4.iam.gserviceaccount.com` | Cloud Build Validation SA | Active | Read-only PR/`main` validation, shell-script governance audit, and read-only PIAM coordination | N/A (never a runtime SA) | `deploy/cloud-build/validation.cloudbuild.yaml`, `deploy/cloud-build/shell-script-governance-audit.cloudbuild.yaml`, `deploy/cloud-build/piam-governance-coordination.cloudbuild.yaml` | **PROTECTED** — read-only validation (`roles/logging.logWriter`, `roles/storage.objectViewer` only); zero deploy, Secret Manager, or mutation permissions |
| `ais-gemini-key-896645ef4fc7445@797788066041.iam.gserviceaccount.com` | Dedicated AI Identity | Active (Impersonation Target) | Dedicated Gemini / Vertex AI target identity impersonated by `backend-runtime` via `server/ai/impersonatedGeminiCredentials.ts` | N/A (never a Cloud Run runtime SA) | Referenced via `AI_IMPERSONATED_SERVICE_ACCOUNT` | **DO NOT RENAME OR ATTACH TO FRONTENDS** — retains existing `roles/aiplatform.user`; impersonated by `backend-runtime` via existing `roles/iam.serviceAccountTokenCreator` |
| `provisioning-agent-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | Runtime | Active | Cloud Run service `curriculum-provisioning-agent` | Managed in GCP | Governed | **PROTECTED** — cannot self-approve Path B project creation |
| `billing-payments-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | Runtime | Active | Cloud Run service `curriculum-billing-payments` | Managed in GCP | Governed | **PROTECTED** — isolated billing/webhook runtime |
| `payment-provider-provisioner-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | Job Runtime | Active | Cloud Run Job `curriculum-payment-provider-provisioner` | `deploy/cloud-run/curriculum-payment-provider-provisioner-job.yaml` | Governed | **PROTECTED** — established job runtime identity |
| `vertex-express@curious-subject-477114-e4.iam.gserviceaccount.com` | Legacy (Designated for Controlled Eventual Deprecation) | **Deprecated Target — Active Known Dependency Protected** | Legacy identity previously attached to `curriculum-server`; at least one impersonation service is known to depend on it | None for new workloads (detached from `curriculum-server` in repo) | None (explicitly rejected as `curriculum-server` deploy target) | **NOT PERMANENT; DO NOT DISABLE, DELETE, DETACH, OR STRIP REQUIRED PERMISSIONS PREMATURELY** — preserve known impersonation-service dependency until separately approved progressive migration and retirement approval |

---

## 2. Controlled Migration from `vertex-express` to `cs-frontend-runtime`

### Why `vertex-express` Is Retired from `curriculum-server`
The legacy `vertex-express@curious-subject-477114-e4.iam.gserviceaccount.com` identity carries eight over-privileged roles that violate frontend workload isolation. **None** of these roles are transferred to `cs-frontend-runtime` or `cf-frontend-runtime`:

| Legacy `vertex-express` Role | Permitted on Frontends? | Correct Governance Owner / Disposition |
|---|---|---|
| `roles/aiplatform.admin` | **NO** | Never required by frontends; audit non-frontend usage before revocation |
| `roles/aiplatform.expressUser` | **NO** | Never required by frontends or granted without separate evidence and approval |
| `roles/aiplatform.user` | **NO** | Dedicated impersonated Gemini SA (`ais-gemini-key-896645ef4fc7445@797788066041.iam.gserviceaccount.com`) only; `backend-runtime` impersonates it via `roles/iam.serviceAccountTokenCreator` |
| `roles/artifactregistry.admin` | **NO** | CI/CD image publishing uses least-privilege `roles/artifactregistry.writer` on `curriculum-ci-deployer` |
| `roles/chat.admin` | **NO** | Audit external Workspace/Chat dependency separately before decommissioning |
| `roles/cloudsql.admin` | **NO** | Frontends have zero direct DB access; Supabase PostgreSQL is the primary shared DB provider, and `roles/cloudsql.client` applies only to approved standalone Cloud SQL deployments |
| `roles/compute.instanceGroupManagerServiceAgent` | **NO** | Audit legacy Compute Engine / MIG dependency separately before decommissioning |
| `roles/developerconnect.readTokenAccessor` | **NO** | Audit legacy Developer Connect / repo connector bindings before decommissioning |

### Governing Policy: Controlled Eventual Deprecation of `vertex-express`

`vertex-express@curious-subject-477114-e4.iam.gserviceaccount.com` is designated for **controlled eventual deprecation**:

- **Not a Permanent Runtime Identity**: Vertex Express is **not** intended to remain a permanent, general-purpose runtime identity.
- **Progressive Migration**: Its remaining responsibilities are to be migrated progressively to appropriate purpose-specific service accounts.
- **Service Continuity Required**: Deprecation must be controlled and must preserve existing service functionality throughout every transition stage.
- **Known Impersonation-Service Dependency Protected**: At least one impersonation service is already known to depend on Vertex Express. Existing known dependencies must remain operational until their separately approved migration; do **not** assume that Vertex Express can presently be retired.
- **No Premature Destructive Action**: Vertex Express must **not** be disabled, deleted, detached from dependent workloads, or stripped of required permissions prematurely.
- **Approval-Gated Final Retirement**: Final retirement is permitted **only** after all relevant migration and operational approval stages have been completed.

### Explicit Migration Stage Status (No Conflation of Repo vs Live State)

| Stage | Description | Current Status |
|---|---|---|
| **Stage 1** | Repository configuration updated (manifest, workflow, governance registry, Cloud SQL isolation, tests, docs) | **COMPLETE** (in workspace changes pending PR merge) |
| **Stage 2** | CI validation passed (`deploy/cloud-build/validation.cloudbuild.yaml` + repository test suite) | **LOCAL TESTS PASSED; LIVE CLOUD BUILD VALIDATION TRIGGER PENDING PR** |
| **Stage 3** | Production deployment completed (controlled rollout via `deploy/cloud-build/deploy-curriculum-server.cloudbuild.yaml` on `main`) | **PENDING** (awaiting PR approval, merge, and operator deployment) |
| **Stage 4** | Live Cloud Run identity verified (`gcloud run services describe curriculum-server` confirms `cs-frontend-runtime` + `/healthz`/`/readyz`/proxy smoke tests pass) | **PENDING** |
| **Stage 5** | `curriculum-server` detached (zero live `curriculum-server` Cloud Run revisions receiving traffic with `vertex-express` + soak period completed; other known dependencies preserved) | **PENDING** |
| **Stage 6** | Eventual retirement of `vertex-express` (permitted **only** after separately approved migration of all remaining responsibilities — including the known impersonation-service dependency — and final operational retirement approval) | **PENDING (SEPARATE APPROVED MIGRATIONS & RETIREMENT APPROVAL REQUIRED)** |

---

## 3. Retired Legacy GitHub Actions WIF Trust Chain & Cloud Build Approval Authorities

> **STATUS: RETIRED PENDING LIVE GCP/GITHUB CLEANUP** — All 8 GitHub Actions workflows and `server/csiime/githubActionsAdapter.ts` are deleted. Google Cloud Build is the sole authoritative CI/CD engine. See `docs/security/GITHUB_ACTIONS_WIF_RETIREMENT_RECONCILIATION.md` for exact operator revocation commands.

- **Retired Legacy WIF Pool**: `github-actions-pool` (location `global`, project number `797788066041`) — **NO ACTIVE REPOSITORY EXECUTION DEPENDENCY**; tracked for live operator revocation.
- **Retired Legacy WIF Provider**: `projects/797788066041/locations/global/workloadIdentityPools/github-actions-pool/providers/github-actions-provider` — while live cleanup is pending, `validateWifProviderPolicy()` continues to enforce strict repo pinning (`beresdowds-afk/CurriculumServer-`) against wildcards or untrusted repos.
- **Retired `roles/iam.workloadIdentityUser` PrincipalSet (Pending Live Revocation)**:
  `principalSet://iam.googleapis.com/projects/797788066041/locations/global/workloadIdentityPools/github-actions-pool/attribute.repository/beresdowds-afk/CurriculumServer-`
- **Deployer Least-Privilege Boundaries (`curriculum-ci-deployer` — Active Google Cloud Build SA)**:
  - **Required**: service-scoped `roles/run.developer`, `roles/iam.serviceAccountUser` (scoped strictly to `{cs-frontend-runtime, cf-frontend-runtime, backend-runtime, scme-runtime}`), `roles/artifactregistry.writer` (`curriculum-registry`), `roles/logging.logWriter`.
  - **Permanently Forbidden**: `roles/owner`, `roles/editor`, `roles/iam.securityAdmin`, `roles/resourcemanager.organizationAdmin`, `roles/resourcemanager.projectIamAdmin`, `roles/billing.admin`, and any user-managed static JSON service account keys (`userManagedKeyCount` must equal `0`).
- **Authoritative Human Approval Gates (Google Cloud Build + Independent PIAM — Replaces Retired GitHub Environments)**:
  - Native Google Cloud Build `approvalConfig.approvalRequired: true` in `deploy/cloud-build/privileged-execution-triggers.yaml` (`curriculum-csiime-governed-execution`, `curriculum-csiime-destructive-decommission`, `curriculum-piam-governance-coordination`, `curriculum-provision-postgresql-databases`) and `deploy/cloud-build/shell-script-governance-triggers.yaml` (`shell-script-controlled-execution`), combined with independent PIAM verification.
  - Legacy GitHub Environments (`production`, `csiime-privileged-staging`, `csiime-privileged-production`, `piam-review`, `provisioning-staging`, `provisioning-production`) are **RETIRED** and scheduled for operator removal in GitHub repository settings.
