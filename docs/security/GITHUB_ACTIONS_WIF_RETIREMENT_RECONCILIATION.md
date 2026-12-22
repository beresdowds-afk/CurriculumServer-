# Curriculum Server — GitHub Actions WIF Retirement & IAM Reconciliation

**Document Status:** Authoritative Security & IAM Reconciliation (WP6 / WP10)  
**GCP Project ID:** `curious-subject-477114-e4` (Project Number: `797788066041`)  
**Primary Region:** `europe-west1`  
**Authoritative Code References:** `server/csiime/iamSpecificationRegistry.ts`, `server/security/identityAndWifGovernance.ts`  

> **Honest Live-State Disclosure:** Repository IAM specifications, governance invariants, and automated verification tests are complete and verified. Live GCP IAM policy bindings and Workload Identity Federation (WIF) pool deletions have **not** been executed from this workspace and remain **NOT VERIFIED / OPERATOR ACTION REQUIRED**.

---

## 1. Active Authoritative Cloud Build Service Accounts (Zero New SAs Created)

| Service Account | Role Classification | Permitted Scope | Explicitly Prohibited Scope |
|---|---|---|---|
| `scme-build-validator@curious-subject-477114-e4.iam.gserviceaccount.com` | `CLOUD_BUILD_VALIDATION_SA` | Read-only PR/main/manual software validation (`validation.cloudbuild.yaml`), shell-script governance audits, and read-only PIAM governance coordination (`roles/logging.logWriter`, optional `roles/storage.objectCreator` on audit bucket) | Zero Cloud Run deploy, zero Artifact Registry write, zero Secret Manager read, zero IAM mutation |
| `curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com` | `CLOUD_BUILD_EXECUTION_SA` | Routine main-branch deployment of the 4 core Cloud Run services (`roles/artifactregistry.writer`, `roles/run.developer`, `roles/iam.serviceAccountUser` on the 4 app runtime SAs, `roles/logging.logWriter`) and approved Tier B/C CS-IIME & PostgreSQL provisioning | Zero PR trigger access; never used as an application Cloud Run runtime SA |

---

## 2. Preserved Application & Standalone Provisioning Runtime Service Accounts

These identities are strictly preserved for runtime/provisioning workloads and are **explicitly forbidden** from being assigned as Cloud Build trigger execution identities:

### Application Runtime Service Accounts
- `cs-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` (`curriculum-server`)
- `cf-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` (`curriculum-flow`)
- `backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` (`unified-backend`)
- `scme-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` (`curriculum-scme`, internal-only)
- `payment-provider-provisioner-runtime@curious-subject-477114-e4.iam.gserviceaccount.com`
- `ais-gemini-key-896645ef4fc7445@curious-subject-477114-e4.iam.gserviceaccount.com` (preserved Gemini runtime identity)

### Standalone School-Instance Provisioning Service Accounts (Preserved)
- `provisioning-agent-runtime@curious-subject-477114-e4.iam.gserviceaccount.com`
- `provisioning-controller@curious-subject-477114-e4.iam.gserviceaccount.com`
- `provisioning-orchestrator@curious-subject-477114-e4.iam.gserviceaccount.com`
- `project-factory@curious-subject-477114-e4.iam.gserviceaccount.com`
- `domain-manager@curious-subject-477114-e4.iam.gserviceaccount.com`
- `infrastructure-deployer@curious-subject-477114-e4.iam.gserviceaccount.com`

---

## 3. Forbidden Default & Deprecated Service Accounts

| Service Account | Disposition | Notes |
|---|---|---|
| `vertex-express@curious-subject-477114-e4.iam.gserviceaccount.com` | **DEPRECATED — FORBIDDEN IN CLOUD BUILD** | Strictly barred from all Cloud Build triggers and new bindings. Live deletion is held pending controlled audit of known legacy impersonation dependency (`P3_IDENTITY_RECONCILIATION.md`). |
| `797788066041@cloudbuild.gserviceaccount.com` | **FORBIDDEN** | Legacy default Cloud Build SA; prohibited by `verify-cicd-authority.ts` Invariant #11. |
| `797788066041-compute@developer.gserviceaccount.com` | **FORBIDDEN** | Default Compute Engine SA; prohibited by `verify-cicd-authority.ts` Invariant #11. |

---

## 4. Retired Legacy GitHub Actions WIF Trust (`github-actions-pool`)

In `server/csiime/iamSpecificationRegistry.ts`:
- Grant ID `iam-ci-wif-federation-trust` is reclassified to status `RETIRED_LEGACY_WIF_PENDING_LIVE_CLEANUP` with lifecycle `'temporary'`.
- `validateIamSpecificationRegistry()` enforces two new hard invariants verified by `server/csiime/infrastructureRequirementsContract.test.ts`:
  - `activeGithubActionsWifProhibited === true` (fails if any active non-retired WIF binding targets `github-actions-pool` or `token.actions.githubusercontent.com`)
  - `cloudBuildAuthoritativeIdentitiesPresent === true` (verifies `curriculum-ci-deployer` and `scme-build-validator` are registered).

### Target Legacy WIF Resources for Live Revocation
1. **IAM Binding on `curriculum-ci-deployer`**:
   - Role: `roles/iam.workloadIdentityUser`
   - Member: `principalSet://iam.googleapis.com/projects/797788066041/locations/global/workloadIdentityPools/github-actions-pool/attribute.repository/beresdowds-afk/CurriculumServer-`
2. **WIF OIDC Provider**: `github-actions-provider` (or project-verified provider name) under `github-actions-pool`
3. **WIF Pool**: `projects/797788066041/locations/global/workloadIdentityPools/github-actions-pool`

---

## 5. Operator Live Revocation & Verification Commands (Run in Authorized GCP Shell)

Execute **only after** live Cloud Build validation and deployment triggers are active and confirmed healthy:

```bash
# 1. Inspect current IAM bindings on curriculum-ci-deployer and scme-build-validator
gcloud iam service-accounts get-iam-policy \
  curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com \
  --project=curious-subject-477114-e4

gcloud projects get-iam-policy curious-subject-477114-e4 \
  --flatten="bindings[].members" \
  --filter="bindings.members:scme-build-validator@curious-subject-477114-e4.iam.gserviceaccount.com" \
  --format="table(bindings.role)"

# 2. Inspect existing github-actions-pool and its providers
gcloud iam workload-identity-pools list --location=global --project=curious-subject-477114-e4
gcloud iam workload-identity-pools providers list \
  --workload-identity-pool=github-actions-pool \
  --location=global \
  --project=curious-subject-477114-e4

# 3. Remove workloadIdentityUser binding from curriculum-ci-deployer
gcloud iam service-accounts remove-iam-policy-binding \
  curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com \
  --project=curious-subject-477114-e4 \
  --role="roles/iam.workloadIdentityUser" \
  --member="principalSet://iam.googleapis.com/projects/797788066041/locations/global/workloadIdentityPools/github-actions-pool/attribute.repository/beresdowds-afk/CurriculumServer-"

# 4. Disable first, then delete the legacy GitHub Actions WIF pool
gcloud iam workload-identity-pools update github-actions-pool \
  --location=global \
  --project=curious-subject-477114-e4 \
  --disabled

# After confirming zero errors across Cloud Build pipelines:
gcloud iam workload-identity-pools delete github-actions-pool \
  --location=global \
  --project=curious-subject-477114-e4
```
