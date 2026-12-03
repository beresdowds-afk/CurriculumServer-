# Priority 3 — Production Service Account Identity Reconciliation & WIF Governance

- **GCP Project**: `curious-subject-477114-e4` (Project Number: `797788066041`)
- **Region**: `europe-west1`
- **Repository**: `beresdowds-afk/CurriculumServer-`
- **Source of Truth in Code**: `server/security/identityAndWifGovernance.ts`

---

## 1. Authoritative Production Identity Ownership Matrix

Every active production workload in `curious-subject-477114-e4` has a strictly scoped service account. No CI deployer identity is ever attached as a Cloud Run runtime identity.

| Service Account | Category | Status | Owned Workload | Canonical Manifest | Canonical Workflow | Deletion / Migration Policy |
|---|---|---|---|---|---|---|
| `curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com` | CI Deployer | Active | GitHub Actions keyless WIF deploy & CS-IIME governed Path B worker | N/A | `.github/workflows/deploy-*.yml`, `.github/workflows/csiime-governed-execution.yml` | **PROTECTED** — required for keyless WIF deployments; zero static user keys |
| `vertex-express@curious-subject-477114-e4.iam.gserviceaccount.com` | Runtime | Active | Cloud Run service `curriculum-server` (`https://curriculumserver.com.ng`) | `deploy/cloud-run/curriculum-server-service.yaml` | `.github/workflows/deploy-curriculum-server.yml` | **DO NOT DELETE** — established live runtime SA (see Section 2) |
| `cs-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | Runtime | Reserved Candidate (Inactive) | Future governed target identity for `curriculum-server` | None (not active) | None (not active) | Preserve as reserved candidate until live `vertex-express` dependency audit completes |
| `cf-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | Runtime | Active | Cloud Run service `curriculum-flow` (`https://curriculumflow.com.ng` & `*.curriculumflow.com.ng`) | `deploy/cloud-run/curriculum-flow-service.yaml` | `.github/workflows/deploy-curriculum-flow.yml` | **PROTECTED** — established live runtime identity |
| `backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | Runtime | Active | Cloud Run service `unified-backend` (API, PostgreSQL RLS runtime, Vertex AI Gateway) | `deploy/cloud-run/unified-backend-service.yaml` | `.github/workflows/deploy-unified-backend.yml` | **PROTECTED** — established live runtime identity |
| `provisioning-agent-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | Runtime | Active | Cloud Run service `curriculum-provisioning-agent` | Managed in GCP | Governed | **PROTECTED** — cannot self-approve Path B project creation |
| `billing-payments-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | Runtime | Active | Cloud Run service `curriculum-billing-payments` | Managed in GCP | Governed | **PROTECTED** — isolated billing/webhook runtime |
| `payment-provider-provisioner-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | Job Runtime | Active | Cloud Run Job `curriculum-payment-provider-provisioner` | `deploy/cloud-run/curriculum-payment-provider-provisioner-job.yaml` | Governed | **PROTECTED** — established job runtime identity |

---

## 2. Reconciliation of `vertex-express` vs `cs-frontend-runtime`

### Historical Drift Resolved in P3.3
- Before P3.3, `deploy/cloud-run/curriculum-server-service.yaml` referenced a non-canonical placeholder (`curriculum-server-runtime`) and `deploy/cloud-run/curriculum-flow-service.yaml` referenced (`curriculum-flow-runtime`), conflicting with the live Cloud Run workflows (`.github/workflows/deploy-curriculum-server.yml` -> `vertex-express`, `.github/workflows/deploy-curriculum-flow.yml` -> `cf-frontend-runtime`).
- Both manifests are now reconciled to the established live identities and verified automatically by `auditRepositoryIdentityAndWorkflowCompliance()` in CI and `server/p3SecurityIntegrity.test.ts`.

### Why `vertex-express` Is Preserved (Non-Destructive Policy)
- `vertex-express@curious-subject-477114-e4.iam.gserviceaccount.com` is the active live runtime identity attached to `curriculum-server`.
- Silently swapping `curriculum-server` to `cs-frontend-runtime` or deleting `vertex-express` without a live IAM/Secret Manager/Cloud Run dependency audit could break production traffic or legacy Vertex/Secret bindings.
- **Controlled Future Migration Protocol** (only after live audit passes):
  1. Run a read-only dependency inventory of every IAM binding, Secret Manager accessor binding, Cloud Run revision, and scheduler/trigger referencing `vertex-express`.
  2. Grant only the verified minimal runtime permissions to `cs-frontend-runtime` and grant `curriculum-ci-deployer` scoped `roles/iam.serviceAccountUser` on `cs-frontend-runtime`.
  3. Deploy a canary revision of `curriculum-server` with `--no-traffic` using `cs-frontend-runtime` and verify `/healthz`, `/readyz`, `/api/v1/identity`, and proxied `/api/v1/sync/*`.
  4. Shift traffic gradually; retain `vertex-express` disabled/unattached during rollback soak before any decommissioning decision.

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
  - **Required**: `roles/run.admin`, `roles/iam.serviceAccountUser` (scoped to runtime SAs), `roles/artifactregistry.writer`.
  - **Permanently Forbidden**: `roles/owner`, `roles/editor`, `roles/iam.securityAdmin`, `roles/resourcemanager.organizationAdmin`, `roles/resourcemanager.projectIamAdmin`, `roles/billing.admin`, and any user-managed static JSON service account keys (`userManagedKeyCount` must equal `0`).
- **Protected GitHub Environments**:
  - `production` (required reviewers, prevent self-review, protected `main` branch) for `deploy-curriculum-server.yml`, `deploy-curriculum-flow.yml`, and `deploy-unified-backend.yml`.
  - `csiime-privileged-production` (required reviewers, prevent self-review, protected `main` branch) for `csiime-governed-execution.yml`.
