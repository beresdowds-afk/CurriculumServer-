# Least-Privilege IAM & Service-Account Permission Matrix (Stage 7 Pre-Provisioning)

- **GCP Project**: `curious-subject-477114-e4` (Project Number `797788066041`, Region `europe-west1`)
- **Central Production Database Provider**: **Supabase PostgreSQL** (replacing Cloud SQL as the central production database target; zero `roles/cloudsql.client` or `roles/cloudsql.admin` grants are required for central Supabase PostgreSQL runtime workloads).
- **Machine-Verifiable Source**: `server/csiime/iamSpecificationRegistry.ts` (`validateIamSpecificationRegistry()` tested in `server/csiime/infrastructureRequirementsContract.test.ts` and `server/p3SecurityIntegrity.test.ts`) and `server/scme/secretManagerAdapter.ts` (`verifySecretIamCompliance()` tested in `server/scme/scmeStage6Integration.test.ts`).
- **Related Prior Audit**: `docs/infrastructure/PHASE_4_IAM_RECONCILIATION.md`, `docs/security/AUDIT_SIGNING_KMS_INFRASTRUCTURE.md`.
- **Live Status**: **REPOSITORY SPECIFICATION RECONCILED AND LOCALLY VERIFIED; ZERO LIVE GCP IAM OR INFRASTRUCTURE MUTATIONS EXECUTED.**

---

## 1. Identity Governance & Separation Invariants

1. **Dedicated Workload Identities (Zero Shared Runtime SAs)**:
   - `cs-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` — Curriculum Server frontend (`roles/logging.logWriter` and `roles/monitoring.metricWriter` **ONLY**; zero database, Secret Manager, KMS, or AI privileges).
   - `cf-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` — Curriculum Flow frontend (`roles/logging.logWriter` and `roles/monitoring.metricWriter` **ONLY**; zero database, Secret Manager, KMS, or AI privileges).
   - `backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` — Unified Backend Cloud Run runtime (`unified-backend`). Connects to Supabase PostgreSQL strictly via `curriculum-postgres-runtime-url` (`curriculum_runtime` non-owner role on Supavisor `:6543`). Holds resource-scoped Secret Manager access, bucket-scoped storage access, KMS asymmetric signing (`roles/cloudkms.signerVerifier`) on the dedicated audit-signing key ONLY, Cloud Run invoker on internal `curriculum-scme`, and `roles/iam.serviceAccountTokenCreator` on the dedicated Gemini SA. Holds **NO** access to `curriculum-postgres-migration-url`, **NO** `roles/secretmanager.admin`, **NO** `roles/cloudkms.admin`, and **NO** direct `roles/aiplatform.user`.
   - `scme-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` — Internal-only Central Secrets & Credentials Management Engine (`curriculum-scme`, `run.googleapis.com/ingress: internal`). Connects to Supabase PostgreSQL strictly via `curriculum-postgres-runtime-url` (`curriculum_runtime` non-owner role on Supavisor `:6543`). Holds resource-scoped KMS encrypt/decrypt (`roles/cloudkms.cryptoKeyEncrypterDecrypter`) on `curriculum-scme-master-key` ONLY, and resource-scoped Secret Manager access (`secretAccessor`, `secretVersionAdder`, `secretVersionManager`, and read-only `secretmanager.secrets.getIamPolicy` / `viewer`) strictly on SCME-managed secrets (`scme-*`) + `curriculum-postgres-runtime-url` + `curriculum-control-plane-secret`. Holds **NO** access to `curriculum-postgres-migration-url`, **NO** `roles/secretmanager.admin` (no IAM mutation rights — `setIamPolicy` is prohibited), **NO** `roles/cloudkms.admin`, and **NO** access to the audit-signing private key.
   - `payment-provider-provisioner-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` — Cloud Run Job for isolated payment-provider provisioning. Strictly scoped to its own webhook/provisioning secrets and telemetry; holds **NO** access to `curriculum-postgres-migration-url`, `curriculum-control-plane-secret`, SCME master KMS key, or audit-signing KMS key.
   - `curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com` — GitHub Actions keyless Workload Identity Federation (`github-actions-pool`, restricted to `attribute.repository == "beresdowds-afk/CurriculumServer-"`). **Exclusive** non-human accessor of `curriculum-postgres-migration-url` for controlled migration jobs (`:5432` direct/session). Never attached as a Cloud Run runtime service account.
   - `ais-gemini-key-896645ef4fc7445@797788066041.iam.gserviceaccount.com` — Dedicated Gemini / Vertex AI impersonation target holding `roles/aiplatform.user`, impersonated by `backend-runtime` via `roles/iam.serviceAccountTokenCreator`. Never attached to Cloud Run services or frontends.
   - `vertex-express@curious-subject-477114-e4.iam.gserviceaccount.com` — **Legacy identity excluded from all active manifests and grants**, pending controlled production detachment and dependency audit.

2. **Zero Broad Project-Wide Administrative Roles**:
   - Project-wide `roles/owner`, `roles/editor`, `roles/iam.securityAdmin`, `roles/secretmanager.admin`, and `roles/cloudkms.admin` are strictly forbidden on all runtime and CI service accounts.
   - Every Secret Manager and Cloud KMS binding MUST be applied at the **individual secret or individual cryptoKey resource level**, never at the project level.

3. **Runtime vs. Migration Database Credential Separation**:
   - `curriculum-postgres-runtime-url` (Supabase Supavisor `:6543`, non-owner `curriculum_runtime`, `NOSUPERUSER NOBYPASSRLS`) -> accessible ONLY to `backend-runtime`, `scme-runtime`, and `curriculum-ci-deployer` (verification).
   - `curriculum-postgres-migration-url` (Supabase Direct/Session `:5432`, privileged migrator role) -> accessible **EXCLUSIVELY** to `curriculum-ci-deployer` (and break-glass human DBA during audited maintenance). **Zero** Cloud Run runtime service accounts (`backend-runtime`, `scme-runtime`, `cs-frontend-runtime`, `cf-frontend-runtime`, `payment-provider-provisioner-runtime`) may hold any binding on `curriculum-postgres-migration-url`.

4. **IAM Verification & Readiness Endpoint Protection**:
   - `GET /api/v1/scme/health` is minimal liveness-only (`{ success, service, status: "alive", timestamp }`) for Cloud Run startup/liveness probes and exposes zero GCP project IDs, service accounts, KMS keys, or IAM data.
   - `GET /api/v1/scme/readiness` and `POST /api/v1/scme/credentials/:id/verify-iam` are strictly protected by verified platform administrator authentication and granular SCME RBAC (`scme.dashboard.read` / `scme.credentials.read` + `scme.audit.read`) via `requireScmePermission()` in `server/scme/scmeRoutes.ts`. Unauthenticated requests (`401`), tenant tokens (`401`/`403`), internal service tokens (`401`), and unprivileged platform administrators (`403`) are all rejected fail-closed.
   - `GoogleScmeSecretManagerAdapter.verifySecretIamCompliance()` uses read-only `GET :getIamPolicy` calls exclusively and never calls `setIamPolicy`.

---

## 2. Cloud Run Workload Identity Matrix

| Workload / Service | Cloud Run Ingress | Runtime Service Account | Allowed Project-Level Roles (Telemetry Only) | Resource-Scoped Access | Explicitly Prohibited Access |
|---|---|---|---|---|---|
| `curriculum-server` (Frontend) | External | `cs-frontend-runtime@...` | `roles/logging.logWriter`, `roles/monitoring.metricWriter` | None | All DB secrets, all SCME secrets, KMS, Vertex AI, GCS, Cloud Run Admin |
| `curriculum-flow` (Frontend) | External | `cf-frontend-runtime@...` | `roles/logging.logWriter`, `roles/monitoring.metricWriter` | None | All DB secrets, all SCME secrets, KMS, Vertex AI, GCS, Cloud Run Admin |
| `unified-backend` (Core API) | External | `backend-runtime@...` | `roles/logging.logWriter`, `roles/monitoring.metricWriter` | Runtime DB secret, `CONTROL_PLANE_SECRET`, PSP webhook secrets, GCS bucket, `central-audit-ledger-signer` KMS key (`signerVerifier`), `curriculum-scme` (`run.invoker`), Gemini SA (`serviceAccountTokenCreator`) | `curriculum-postgres-migration-url`, `curriculum-scme-master-key`, `roles/secretmanager.admin`, `roles/cloudkms.admin`, `roles/cloudsql.*` (for central Supabase DB), direct `roles/aiplatform.*` |
| `curriculum-scme` (Internal SCME) | **Internal only** | `scme-runtime@...` | `roles/logging.logWriter`, `roles/monitoring.metricWriter` | Runtime DB secret, `CONTROL_PLANE_SECRET`, `curriculum-scme-master-key` (`cryptoKeyEncrypterDecrypter`), SCME-managed secrets (`scme-*`) scoped accessor/version-manager/viewer (read-only IAM inspection) | `curriculum-postgres-migration-url`, `central-audit-ledger-signer`, `roles/secretmanager.admin` (no `setIamPolicy`), `roles/cloudkms.admin`, `roles/cloudsql.*`, external ingress |
| `curriculum-payment-provider-provisioner` (Job) | Job (no HTTP) | `payment-provider-provisioner-runtime@...` | `roles/logging.logWriter`, `roles/monitoring.metricWriter` | Scoped payment-provider provisioning secret(s) only | `curriculum-postgres-migration-url`, `curriculum-postgres-runtime-url`, `CONTROL_PLANE_SECRET`, KMS keys, SCME master key |
| CI/CD & Controlled Migration Jobs | GitHub Actions WIF | `curriculum-ci-deployer@...` | None broad (strictly resource-scoped below) | Artifact Registry `writer` (`curriculum-images`), Cloud Run `developer` (the 4 services + job), `serviceAccountUser` on `{cs-frontend-runtime, cf-frontend-runtime, backend-runtime, scme-runtime, payment-provider-provisioner-runtime}`, `secretAccessor` on `curriculum-postgres-migration-url`, `curriculum-postgres-runtime-url`, `curriculum-control-plane-secret` | `roles/owner`, `roles/editor`, `roles/iam.securityAdmin`, `roles/secretmanager.admin`, `roles/cloudkms.admin`, attachment as a Cloud Run runtime SA |

---

## 3. Secret Manager Resource-Scoped Permission Matrix

*All bindings are resource-level (`projects/curious-subject-477114-e4/secrets/<SECRET_NAME>`). Project-wide `roles/secretmanager.*` bindings are prohibited.*

| Secret Manager Resource | Purpose | Authorized Principals & Exact Roles | Explicitly Excluded Principals | Live Verification Command |
|---|---|---|---|---|
| `curriculum-postgres-runtime-url` | Supabase PostgreSQL Supavisor `:6543` URL for non-owner `curriculum_runtime` role | `backend-runtime@...`: `roles/secretmanager.secretAccessor`<br>`scme-runtime@...`: `roles/secretmanager.secretAccessor`<br>`curriculum-ci-deployer@...`: `roles/secretmanager.secretAccessor` (post-migration verification) | `cs-frontend-runtime`, `cf-frontend-runtime`, `payment-provider-provisioner-runtime`, `vertex-express`, `allUsers`, `allAuthenticatedUsers` | `gcloud secrets get-iam-policy curriculum-postgres-runtime-url --project=curious-subject-477114-e4` |
| `curriculum-postgres-migration-url` | Supabase PostgreSQL Direct/Session `:5432` URL for privileged migration owner | `curriculum-ci-deployer@...`: `roles/secretmanager.secretAccessor` **(EXCLUSIVE non-human accessor)** | **ALL Cloud Run runtime SAs** (`backend-runtime`, `scme-runtime`, `cs-frontend-runtime`, `cf-frontend-runtime`, `payment-provider-provisioner-runtime`, `vertex-express`) | `gcloud secrets get-iam-policy curriculum-postgres-migration-url --project=curious-subject-477114-e4` |
| `curriculum-control-plane-secret` | 32+ char HMAC key for `control_plane.authorization_context_keys` & signed DB contexts | `backend-runtime@...`: `roles/secretmanager.secretAccessor`<br>`scme-runtime@...`: `roles/secretmanager.secretAccessor`<br>`curriculum-ci-deployer@...`: `roles/secretmanager.secretAccessor` (key sync during `db:migrate`) | `cs-frontend-runtime`, `cf-frontend-runtime`, `payment-provider-provisioner-runtime`, `vertex-express` | `gcloud secrets get-iam-policy curriculum-control-plane-secret --project=curious-subject-477114-e4` |
| `curriculum-psp-webhook-secrets` (and per-provider payment secrets) | Payment provider webhook signing verification | `backend-runtime@...`: `roles/secretmanager.secretAccessor`<br>`payment-provider-provisioner-runtime@...`: `roles/secretmanager.secretAccessor` (only for its assigned provider secret) | `cs-frontend-runtime`, `cf-frontend-runtime`, `vertex-express` | `gcloud secrets get-iam-policy <SECRET> --project=curious-subject-477114-e4` |
| `scme-<env>-<credential-name>` (SCME-managed secrets) | Platform/tenant external credentials managed by CS-SCME | `scme-runtime@...`: `roles/secretmanager.secretAccessor`, `roles/secretmanager.secretVersionAdder`, `roles/secretmanager.secretVersionManager`, `roles/secretmanager.viewer` (read-only metadata & `getIamPolicy`)<br>Authorized consuming workload SA (if direct access is explicitly approved): `roles/secretmanager.secretAccessor` | `cs-frontend-runtime`, `cf-frontend-runtime`, `vertex-express`, `roles/secretmanager.admin`, `roles/owner`, `roles/editor`, `allUsers`, `allAuthenticatedUsers` | `gcloud secrets get-iam-policy scme-<env>-<name> --project=curious-subject-477114-e4` + authenticated `POST /api/v1/scme/credentials/:id/verify-iam` |

> **Note on SCME Secret Creation & IAM Verification (`scme-runtime`)**: `scme-runtime` must **never** receive `roles/secretmanager.admin` or `secretmanager.secrets.setIamPolicy`. If CS-SCME registers new secret containers dynamically in Secret Manager, grant only a custom minimal role containing `secretmanager.secrets.create`, `secretmanager.secrets.get`, `secretmanager.secrets.list`, `secretmanager.secrets.getIamPolicy`, `secretmanager.versions.add`, `secretmanager.versions.access`, `secretmanager.versions.disable`, `secretmanager.versions.destroy` — strictly excluding `setIamPolicy` and `secrets.delete`. Alternatively, pre-provision secret containers via IaC/Stage 7 bootstrap and bind `scme-runtime` per-secret.

---

## 4. Cloud KMS Resource-Scoped Permission Matrix

*All bindings are resource-level on the specific `cryptoKey`. Zero runtime service accounts hold `roles/cloudkms.admin`.*

| Cloud KMS Key Resource | Algorithm & Protection | Purpose | Authorized Principal & Exact Role | Explicitly Excluded Principals | Live Verification Command |
|---|---|---|---|---|---|
| `projects/curious-subject-477114-e4/locations/europe-west1/keyRings/curriculum-scme-ring/cryptoKeys/curriculum-scme-master-key` | Symmetric (`ENCRYPT_DECRYPT`, 90-day auto-rotation) | Envelope encryption / decryption of CS-SCME DEKs (`control_plane.scme_encrypted_envelopes`) | `scme-runtime@...`: `roles/cloudkms.cryptoKeyEncrypterDecrypter` | `backend-runtime`, `cs-frontend-runtime`, `cf-frontend-runtime`, `curriculum-ci-deployer`, `payment-provider-provisioner-runtime`, `vertex-express` | `gcloud kms keys get-iam-policy curriculum-scme-master-key --keyring=curriculum-scme-ring --location=europe-west1 --project=curious-subject-477114-e4` |
| `projects/curious-subject-477114-e4/locations/europe-west1/keyRings/curriculum-audit-ring/cryptoKeys/central-audit-ledger-signer` | Asymmetric (`EC_SIGN_P256_SHA256`, HSM or software per plan) | Cryptographic signing and public-key verification of central audit events & checkpoints (`server/security/auditSigningKeyGovernance.ts`) | `backend-runtime@...`: `roles/cloudkms.signerVerifier`<br>(Optional offline audit verifier): `roles/cloudkms.publicKeyViewer` | `scme-runtime` (separation of duties), `cs-frontend-runtime`, `cf-frontend-runtime`, `curriculum-ci-deployer`, `payment-provider-provisioner-runtime`, `vertex-express` | `gcloud kms keys get-iam-policy central-audit-ledger-signer --keyring=curriculum-audit-ring --location=europe-west1 --project=curious-subject-477114-e4` |

---

## 5. Additional Platform Resource Grants (Storage, AI Impersonation, Internal Service-to-Service, WIF)

| Grant ID | Principal | Exact Role | Resource Scope | Verification Command |
|---|---|---|---|---|
| `iam-backend-invoke-scme` | `serviceAccount:backend-runtime@...` | `roles/run.invoker` | `projects/curious-subject-477114-e4/locations/europe-west1/services/curriculum-scme` | `gcloud run services get-iam-policy curriculum-scme --region=europe-west1` |
| `iam-backend-impersonate-gemini-sa` | `serviceAccount:backend-runtime@...` | `roles/iam.serviceAccountTokenCreator` | `projects/797788066041/serviceAccounts/ais-gemini-key-896645ef4fc7445@797788066041.iam.gserviceaccount.com` | `gcloud iam service-accounts get-iam-policy ais-gemini-key-896645ef4fc7445@797788066041.iam.gserviceaccount.com --project=curious-subject-477114-e4` |
| `iam-gemini-sa-vertex-ai-user` | `serviceAccount:ais-gemini-key-896645ef4fc7445@797788066041.iam.gserviceaccount.com` | `roles/aiplatform.user` | `projects/curious-subject-477114-e4/locations/europe-west1` | `gcloud projects get-iam-policy curious-subject-477114-e4 --flatten="bindings[].members" --filter="bindings.members:ais-gemini-key-896645ef4fc7445@"` |
| `iam-backend-storage-object-user` | `serviceAccount:backend-runtime@...` | `roles/storage.objectUser` | `projects/_/buckets/curriculum-server-assets-curious-subject-477114-e4` | `gcloud storage buckets get-iam-policy gs://curriculum-server-assets-curious-subject-477114-e4` |
| `iam-ci-wif-federation-trust` | `principalSet://iam.googleapis.com/projects/797788066041/locations/global/workloadIdentityPools/github-actions-pool/attribute.repository/beresdowds-afk/CurriculumServer-` | `roles/iam.workloadIdentityUser` | `projects/curious-subject-477114-e4/serviceAccounts/curriculum-ci-deployer@...` | `gcloud iam service-accounts get-iam-policy curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com` |
| `iam-ci-artifact-registry-writer` | `serviceAccount:curriculum-ci-deployer@...` | `roles/artifactregistry.writer` | `projects/curious-subject-477114-e4/locations/europe-west1/repositories/curriculum-images` | `gcloud artifacts repositories get-iam-policy curriculum-images --location=europe-west1` |
| `iam-ci-cloudrun-developer` | `serviceAccount:curriculum-ci-deployer@...` | `roles/run.developer` | `projects/curious-subject-477114-e4/locations/europe-west1/services/{curriculum-server,curriculum-flow,unified-backend,curriculum-scme}` + `jobs/curriculum-payment-provider-provisioner` | `gcloud run services get-iam-policy unified-backend --region=europe-west1` |
| `iam-ci-actas-runtime-sas` | `serviceAccount:curriculum-ci-deployer@...` | `roles/iam.serviceAccountUser` | `projects/curious-subject-477114-e4/serviceAccounts/{cs-frontend-runtime,cf-frontend-runtime,backend-runtime,scme-runtime,payment-provider-provisioner-runtime}@...` | `gcloud iam service-accounts get-iam-policy scme-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` |

---

## 6. Cloud SQL Transition & Legacy `vertex-express` Decommissioning Status

- **Cloud SQL Central DB Removal**: Because Supabase PostgreSQL is the central production database, **do NOT provision a new Cloud SQL instance or grant `roles/cloudsql.client` / `roles/cloudsql.admin` for the central platform database** during Stage 7. Any existing legacy `roles/cloudsql.client` grant in `server/csiime/iamSpecificationRegistry.ts` applies strictly to optional dedicated-school Cloud SQL architectures, not the central Supabase PostgreSQL runtime.
- **Legacy `vertex-express` Exclusion**: `vertex-express@curious-subject-477114-e4.iam.gserviceaccount.com` is excluded from all active Cloud Run manifests, provisioning scripts, and `IAM_GRANT_SPECIFICATIONS`. Its historical project roles remain untouched in live GCP pending production cutover, rollback soak, and a separate GCP-wide audit prior to approved revocation.
