# Priority 3 — Production Service Account Identity Reconciliation & WIF Governance

- **GCP Project**: `curious-subject-477114-e4` (Project Number: `797788066041`)
- **Region**: `europe-west1`
- **Repository**: `beresdowds-afk/CurriculumServer-`
- **Source of Truth in Code**: `server/security/identityAndWifGovernance.ts`

---

## 1. Authoritative Production Identity Ownership Matrix

Every active production workload in `curious-subject-477114-e4` has a strictly scoped service account. No CI deployer identity is ever attached as a Cloud Run runtime identity, and neither frontend runtime is permitted AI, database, secret, deployment, or infrastructure permissions.

| Service Account | Category | Status | Owned Workload | Canonical Manifest | Canonical Workflow | Policy & Boundary |
|---|---|---|---|---|---|---|
| `cs-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | Frontend Runtime | **Active Canonical (Repo Migrated; Live Cutover Pending)** | Cloud Run service `curriculum-server` (`https://curriculumserver.com.ng`) | `deploy/cloud-run/curriculum-server-service.yaml` | `.github/workflows/deploy-curriculum-server.yml` | **PROTECTED** — strictly `roles/logging.logWriter` and `roles/monitoring.metricWriter` only; zero DB/AI/secret/deploy roles |
| `cf-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | Frontend Runtime | Active | Cloud Run service `curriculum-flow` (`https://curriculumflow.com.ng` & `*.curriculumflow.com.ng`) | `deploy/cloud-run/curriculum-flow-service.yaml` | `.github/workflows/deploy-curriculum-flow.yml` | **PROTECTED** — strictly `roles/logging.logWriter` and `roles/monitoring.metricWriter` only; zero DB/AI/secret/deploy roles |
| `backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | Backend Runtime | Active | Cloud Run service `unified-backend` (API, PostgreSQL RLS runtime, Secret Manager, ADC source identity for Vertex AI impersonation) | `deploy/cloud-run/unified-backend-service.yaml` | `.github/workflows/deploy-unified-backend.yml` | **PROTECTED** — Cloud SQL/Secret Manager runtime & ADC source identity impersonating `ais-gemini-key-...` via existing `roles/iam.serviceAccountTokenCreator` (no direct `roles/aiplatform.user`) |
| `curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com` | CI Deployer | Active | GitHub Actions keyless WIF deploy & CS-IIME governed Path B worker | N/A (never a runtime SA) | `.github/workflows/deploy-*.yml`, `.github/workflows/csiime-governed-execution.yml` | **PROTECTED** — keyless WIF only; `roles/iam.serviceAccountUser` scoped to `{cs-frontend-runtime, cf-frontend-runtime, backend-runtime}`; zero static keys |
| `ais-gemini-key-896645ef4fc7445@797788066041.iam.gserviceaccount.com` | Dedicated AI Identity | Active (Impersonation Target) | Dedicated Gemini / Vertex AI target identity impersonated by `backend-runtime` via `server/ai/impersonatedGeminiCredentials.ts` | N/A (never a Cloud Run runtime SA) | Referenced via `AI_IMPERSONATED_SERVICE_ACCOUNT` | **DO NOT RENAME OR ATTACH TO FRONTENDS** — retains existing `roles/aiplatform.user`; impersonated by `backend-runtime` via existing `roles/iam.serviceAccountTokenCreator` |
| `provisioning-agent-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | Runtime | Active | Cloud Run service `curriculum-provisioning-agent` | Managed in GCP | Governed | **PROTECTED** — cannot self-approve Path B project creation |
| `billing-payments-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | Runtime | Active | Cloud Run service `curriculum-billing-payments` | Managed in GCP | Governed | **PROTECTED** — isolated billing/webhook runtime |
| `payment-provider-provisioner-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | Job Runtime | Active | Cloud Run Job `curriculum-payment-provider-provisioner` | `deploy/cloud-run/curriculum-payment-provider-provisioner-job.yaml` | Governed | **PROTECTED** — established job runtime identity |
| `vertex-express@curious-subject-477114-e4.iam.gserviceaccount.com` | Legacy (Over-Privileged) | **Legacy — Pending Production Detachment & Decommissioning** | Previously attached to `curriculum-server` prior to controlled cutover | None (detached in repo) | None (explicitly rejected as deploy target) | **DO NOT DELETE OR DISABLE YET** — retain until live cutover, rollback soak, and full non-frontend dependency audit complete |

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
| `roles/cloudsql.admin` | **NO** | Frontends have zero direct DB access; `backend-runtime` uses `roles/cloudsql.client` only |
| `roles/compute.instanceGroupManagerServiceAgent` | **NO** | Audit legacy Compute Engine / MIG dependency separately before decommissioning |
| `roles/developerconnect.readTokenAccessor` | **NO** | Audit legacy Developer Connect / repo connector bindings before decommissioning |

### Explicit Migration Stage Status (No Conflation of Repo vs Live State)

| Stage | Description | Current Status |
|---|---|---|
| **Stage 1** | Repository configuration updated (manifest, workflow, governance registry, Cloud SQL isolation, tests, docs) | **COMPLETE** (in workspace changes pending PR merge) |
| **Stage 2** | CI validation passed (`deploy-curriculum-server.yml` validate job + repository test suite) | **LOCAL TESTS PASSED; GITHUB ACTIONS CI PENDING PR** |
| **Stage 3** | Production deployment completed (controlled rollout via `.github/workflows/deploy-curriculum-server.yml` on `main`) | **PENDING** (awaiting PR approval, merge, and operator deployment) |
| **Stage 4** | Live Cloud Run identity verified (`gcloud run services describe curriculum-server` confirms `cs-frontend-runtime` + `/healthz`/`/readyz`/proxy smoke tests pass) | **PENDING** |
| **Stage 5** | Legacy identity detached (zero live Cloud Run revisions receiving traffic with `vertex-express` + soak period completed) | **PENDING** |
| **Stage 6** | Legacy identity decommissioned (separate GCP audit of all non-frontend bindings, Cloud Audit Logs, Secret Manager, triggers, and approved retirement) | **PENDING (SEPARATE APPROVED CHANGE)** |

---

## 3. Workload Identity Federation (WIF) Trust Chain & Deployer Least-Privilege

- **Canonical WIF Pool**: `github-actions-pool` (location `global`, project number `797788066041`)
- **Canonical WIF Provider**: `projects/797788066041/locations/global/workloadIdentityPools/github-actions-pool/providers/github-actions-provider`
- **Required OIDC Issuer**: `https://token.actions.githubusercontent.com`
- **Required Attribute Mapping**: `google.subject=assertion.sub`, `attribute.repository=assertion.repository`
- **Required Attribute Condition**: exact match on `beresdowds-afk/CurriculumServer-` — logical `||`, wildcards, `startsWith`, `contains`, or empty conditions fail `validateWifProviderPolicy()`.
- **Required `roles/iam.workloadIdentityUser` PrincipalSet**:
  `principalSet://iam.googleapis.com/projects/797788066041/locations/global/workloadIdentityPools/github-actions-pool/attribute.repository/beresdowds-afk/CurriculumServer-`
- **Deployer Least-Privilege Boundaries (`curriculum-ci-deployer`)**:
  - **Required**: `roles/run.admin` / service-scoped `roles/run.developer`, `roles/iam.serviceAccountUser` (scoped strictly to `{cs-frontend-runtime, cf-frontend-runtime, backend-runtime}`), `roles/artifactregistry.writer`.
  - **Permanently Forbidden**: `roles/owner`, `roles/editor`, `roles/iam.securityAdmin`, `roles/resourcemanager.organizationAdmin`, `roles/resourcemanager.projectIamAdmin`, `roles/billing.admin`, and any user-managed static JSON service account keys (`userManagedKeyCount` must equal `0`).
- **Protected GitHub Environments**:
  - `production` (required reviewers, prevent self-review, protected `main` branch) for `deploy-curriculum-server.yml`, `deploy-curriculum-flow.yml`, and `deploy-unified-backend.yml`.
  - `csiime-privileged-production` (required reviewers, prevent self-review, protected `main` branch) for `csiime-governed-execution.yml`.
