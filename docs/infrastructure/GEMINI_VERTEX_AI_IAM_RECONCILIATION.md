# Gemini / Vertex AI IAM Least-Privilege Reconciliation Plan

**GCP Project ID:** `curious-subject-477114-e4`
**GCP Project Number:** `797788066041`
**Primary Region:** `europe-west1`
**Execution Status:** `PROPOSED — NOT EXECUTED` (No live GCP IAM mutations were performed from this build environment.)

**Classification Legend:** `Existing & Verified` | `Missing` | `Excessive` | `Unverified` | `Not Required`

---

## 1. Authoritative Identity Inventory & Target Least-Privilege Matrix

| Identity | Intended Role in AI Architecture | Required IAM Binding & Scope | Prohibited Roles / Bindings | Live GCP Classification |
| :--- | :--- | :--- | :--- | :--- |
| `backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | **Cloud Run Unified Backend runtime identity** (impersonation source) | `roles/iam.serviceAccountTokenCreator` **scoped ONLY on target resource** `projects/curious-subject-477114-e4/serviceAccounts/ais-gemini-key-896645ef4fc7445@797788066041.iam.gserviceaccount.com` | Project-wide `roles/iam.serviceAccountTokenCreator`, `roles/aiplatform.user`, `roles/aiplatform.admin`, `roles/owner`, or `roles/editor` | **`Unverified`** in live GCP (`Existing & Verified` in `deploy/cloud-run/unified-backend-service.yaml`) |
| `ais-gemini-key-896645ef4fc7445@797788066041.iam.gserviceaccount.com` | **Dedicated Gemini / Vertex AI inference identity** (impersonation target) | `roles/aiplatform.user` on project `curious-subject-477114-e4` (minimum Google-managed role for Vertex AI Gemini inference) | Static JSON keys (`iam.serviceAccountKeys`), Cloud SQL, Storage admin, Secret Manager, or IAM admin permissions | **`Unverified`** in live GCP (`Existing & Verified` as `AI_IMPERSONATED_SERVICE_ACCOUNT` in repo config) |
| `cs-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | Curriculum Server frontend Cloud Run identity | Internal backend invocation (`roles/run.invoker` on `unified-backend` only) | `roles/aiplatform.user`, `roles/iam.serviceAccountTokenCreator`, Gemini API keys | **`Not Required`** for AI / **`Unverified`** in live GCP |
| `cf-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | Curriculum Flow frontend Cloud Run identity | Internal backend invocation (`roles/run.invoker` on `unified-backend` only) | `roles/aiplatform.user`, `roles/iam.serviceAccountTokenCreator`, Gemini API keys | **`Not Required`** for AI / **`Unverified`** in live GCP |
| `curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com` | CI/CD deployment identity | `roles/iam.serviceAccountUser` scoped ONLY on deployable runtime SAs (`backend-runtime`, frontend SAs) + Cloud Run / Artifact Registry deploy roles | `roles/iam.serviceAccountTokenCreator` on Gemini SA or `roles/aiplatform.user` | **`Not Required`** for AI inference / **`Unverified`** in live GCP |
| `vertex-express@...` (legacy identity, if present) | **Deprecated legacy Vertex AI identity** | None (target state: disabled/removed after cutover verification) | Any active production Vertex AI binding | **`Excessive`** (if present) / **`Unverified`** in live GCP — do NOT destructively delete prior to cutover verification |
| Provisioned School Instances / School Users | Tenant applications & end users | **ZERO GCP IAM permissions** (application-level entitlements enforced solely by Central AI Gateway + PostgreSQL Forced RLS) | All GCP IAM bindings, API keys, and service-account keys strictly prohibited | **`Not Required`** (`Existing & Verified` zero-credential boundary in code & Migrations `098`/`112`) |

---

## 2. Required Google Cloud APIs

Verify the following APIs are enabled in `curious-subject-477114-e4` (currently **`Unverified`** in live GCP — confirm via Section 3 before cutover; any disabled API is classified **`Missing`**):
1. `aiplatform.googleapis.com` (Vertex AI API)
2. `iamcredentials.googleapis.com` (IAM Service Account Credentials API)
3. `iam.googleapis.com` (Identity and Access Management API)
4. `run.googleapis.com` (Cloud Run Admin API)
5. `sqladmin.googleapis.com` (Cloud SQL Admin API)

---

## 3. Proposed Read-Only Audit Commands (Run First)

```bash
# 1. Verify required APIs
gcloud services list --enabled --project=curious-subject-477114-e4 \
  --filter="config.name:(aiplatform.googleapis.com OR iamcredentials.googleapis.com OR iam.googleapis.com OR run.googleapis.com OR sqladmin.googleapis.com)"

# 2. Audit IAM policy on the dedicated Gemini target service account
gcloud iam service-accounts get-iam-policy \
  ais-gemini-key-896645ef4fc7445@797788066041.iam.gserviceaccount.com \
  --project=curious-subject-477114-e4

# 3. Verify zero user-managed static JSON keys exist on the Gemini service account
gcloud iam service-accounts keys list \
  --iam-account=ais-gemini-key-896645ef4fc7445@797788066041.iam.gserviceaccount.com \
  --managed-by=user \
  --project=curious-subject-477114-e4

# 4. Audit project-level IAM bindings for backend-runtime, Gemini SA, frontend SAs, and legacy identities
gcloud projects get-iam-policy curious-subject-477114-e4 --format=json
```

---

## 4. Proposed Least-Privilege Reconciliation Commands (Apply Only After Security Sign-Off)

```bash
# 1. Grant narrow impersonation ONLY from backend-runtime -> dedicated Gemini SA
gcloud iam service-accounts add-iam-policy-binding \
  ais-gemini-key-896645ef4fc7445@797788066041.iam.gserviceaccount.com \
  --project=curious-subject-477114-e4 \
  --member="serviceAccount:backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com" \
  --role="roles/iam.serviceAccountTokenCreator"

# 2. Grant Vertex AI inference permission ONLY to the dedicated Gemini SA
gcloud projects add-iam-policy-binding curious-subject-477114-e4 \
  --member="serviceAccount:ais-gemini-key-896645ef4fc7445@797788066041.iam.gserviceaccount.com" \
  --role="roles/aiplatform.user"

# 3. Remove any excessive project-wide aiplatform.user or serviceAccountTokenCreator from backend-runtime (if audit reveals them)
# gcloud projects remove-iam-policy-binding curious-subject-477114-e4 \
#   --member="serviceAccount:backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com" \
#   --role="roles/aiplatform.user"
```

---

## 5. Controlled Cutover & Legacy `vertex-express` Deprecation Sequence

1. Run read-only audit commands (Section 3) and capture baseline IAM snapshot.
2. Apply narrow least-privilege bindings (Section 4) and apply Migrations `098` and `112` to staging/production PostgreSQL 17.
3. Deploy `unified-backend` with `deploy/cloud-run/unified-backend-service.yaml`.
4. Execute `npx tsx scripts/verify-vertex-ai-production-auth.ts --live-inference` inside `unified-backend` and verify exit code `0`.
5. Execute `DATABASE_URL=... CONTROL_PLANE_SECRET=... npx tsx --test server/ai/aiPostgresRlsAcceptance.test.ts` against staging/production and confirm `PG-RLS-1` and `PG-RLS-2` pass.
6. Monitor Cloud Logging for 7 days confirming zero requests using `vertex-express`, then **disable** (do not delete) `vertex-express` for 14 days before final deletion.
