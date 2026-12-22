# Live GCP Operator Handover Runbook

**Project:** `curious-subject-477114-e4` (Project Number: `797788066041`)  
**Region:** `europe-west1`  
**Repository:** `beresdowds-afk/CurriculumServer-` (`main`)  
**Notice:** **NONE of the commands in Batches A–E have been executed by AI Studio.** Every production execution command in Batch C MUST pass through CS-IIME + PIAM + Shell Governance + Google Cloud Build with explicit human approval. Do NOT paste real secrets, tokens, or credentials into logs or tickets.

---

## Batch A — Read-Only Inspection (Zero Mutation)

### A1. Project Identity, Billing & Enabled APIs
- **Purpose:** Confirm authoritative GCP project, active billing, and live API enablement status.
- **Required APIs:** `cloudresourcemanager.googleapis.com`, `cloudbilling.googleapis.com`, `serviceusage.googleapis.com`
- **Required Identity / IAM:** Authorized human operator or `scme-build-validator` (`roles/viewer`, `roles/serviceusage.serviceUsageViewer`)
- **Approval Required:** None (read-only)
- **Read-Only Verification Commands:**
```bash
gcloud projects describe curious-subject-477114-e4 --format="json(projectId,projectNumber,lifecycleState)"
gcloud billing projects describe curious-subject-477114-e4 --format=json
GCP_LIVE_READONLY_AUTHORIZED=true npx tsx scripts/gcp-acceptance/verify-live-gcp-readonly.ts
```
- **Expected Result:** `projectNumber="797788066041"`, `lifecycleState="ACTIVE"`, `billingEnabled=true`, all mandatory APIs reported `LIVE_ENABLED_VERIFIED`.
- **Evidence to Capture:** JSON outputs saved to commissioning evidence bucket/ticket.

### A2. IAM Policy, Service Accounts, Secret Manager Metadata & KMS Inspection
- **Purpose:** Verify least-privilege IAM, zero static SA keys, and existence of `curriculum-control-plane-secret` and KMS key rings.
- **Required APIs:** `iam.googleapis.com`, `secretmanager.googleapis.com`, `cloudkms.googleapis.com`
- **Read-Only Verification Commands:**
```bash
gcloud iam service-accounts list --project=curious-subject-477114-e4 --format="table(email,disabled)"
gcloud projects get-iam-policy curious-subject-477114-e4 --format=json
gcloud secrets describe curriculum-control-plane-secret --project=curious-subject-477114-e4 --format="json(name,replication,createTime)"
gcloud secrets versions list curriculum-control-plane-secret --project=curious-subject-477114-e4 --format="table(name,state,createTime)"
gcloud kms keys list --project=curious-subject-477114-e4 --location=europe-west1 --keyring=curriculum-audit-signing --format=json
gcloud kms keys list --project=curious-subject-477114-e4 --location=europe-west1 --keyring=curriculum-scme-ring --format=json
```
- **Expected Result:** Canonical SAs present; zero `roles/owner`/`roles/editor` on runtime/CI SAs; `curriculum-control-plane-secret` has an `ENABLED` version; KMS keys active.

### A3. Cloud Build Triggers, Artifact Registry, Cloud Run Services & Domains
- **Purpose:** Establish adopt-before-create baseline for triggers, images, services, and custom domain mappings.
- **Required APIs:** `cloudbuild.googleapis.com`, `artifactregistry.googleapis.com`, `run.googleapis.com`
- **Read-Only Verification Commands:**
```bash
gcloud builds triggers list --project=curious-subject-477114-e4 --region=europe-west1 --format="table(name,filename,disabled,approvalConfig.approvalRequired,serviceAccount)"
gcloud artifacts repositories list --project=curious-subject-477114-e4 --location=europe-west1 --format=json
gcloud run services list --project=curious-subject-477114-e4 --region=europe-west1 --format="table(metadata.name,status.url,metadata.annotations.'run.googleapis.com/ingress',spec.template.spec.serviceAccountName)"
gcloud beta run domain-mappings list --project=curious-subject-477114-e4 --region=europe-west1 --format=json
```
- **Expected Result:** `unified-backend` and `curriculum-scme` show `ingress=internal`; `curriculumserver.com.ng` and `curriculumflow.com.ng` mappings verified intact.

---

## Batch B — Non-Production Validation (Zero Production Mutation)

### B1. Cloud Build Validation & Ephemeral PostgreSQL 17 Replay (`001–090`)
- **Purpose:** Execute containerized builds and ephemeral PostgreSQL 17 migration + Forced RLS replay on a Cloud Build worker.
- **Required API / Identity:** `cloudbuild.googleapis.com`, `scme-build-validator@curious-subject-477114-e4.iam.gserviceaccount.com`
- **Proposed Execution Command (Non-Mutating Validation Trigger):**
```bash
gcloud builds triggers run curriculum-main-validation \
  --project=curious-subject-477114-e4 \
  --region=europe-west1 \
  --branch=main
```
- **Independent Verification Command:**
```bash
gcloud builds describe "<BUILD_ID>" --project=curious-subject-477114-e4 --region=europe-west1 --format="json(id,status,logUrl,serviceAccount)"
```
- **Expected Result:** `status="SUCCESS"`, all 90 migrations (`001–090`) applied on PG17 with 0 checksum errors and non-owner Forced RLS verified.

### B2. 14-Step Cloud Build Connectivity Suite (Non-Mutating Live Mode)
- **Purpose:** Verify live ADC/OIDC Cloud Build API connectivity using the read-only governance audit trigger.
- **Command:**
```bash
BUILD_COMMIT_SHA="$(git rev-parse HEAD)" npx tsx scripts/cloudbuild/test-cloud-build-connectivity.ts --mode=live
```
- **Expected Result:** `liveConnectivityVerified: true`, `readinessClassification: "PASS_LIVE_VERIFIED"`, `validationOnly: true`.

---

## Batch C — Approval-Required Production Execution (CS-IIME + PIAM + Cloud Build)

> **Hard Gate:** Every command below requires an active PIAM approval reference, verified adopt-before-create baseline (Batch A), green Batch B validation, and native Cloud Build human approval where `approvalRequired: true`.

### C1. Central Supabase PostgreSQL Migration Execution (Separate Migration Credentials)
- **Purpose:** Verify/apply any pending migrations (`001–090`) via `curriculum-provision-postgresql-databases` with `_PROVISION_MODE=supabase-postgres` and `_DRY_RUN=true` first, then approved apply.
- **Required Identity:** `curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com`
- **Required Approval:** PIAM + Cloud Build `approvalRequired: true`
- **Proposed Command (Dry-Run First):**
```bash
gcloud builds triggers run curriculum-provision-postgresql-databases \
  --project=curious-subject-477114-e4 \
  --region=europe-west1 \
  --branch=main \
  --substitutions="_PROVISION_MODE=supabase-postgres,_DRY_RUN=true,_PIAM_APPROVAL_REF=<APPROVED_PIAM_REF>"
```
- **Rollback / Recovery:** Forward-fix SQL migration only (`001–090` immutable); if schema state is compromised, restore from pre-migration Supabase snapshot per `PRODUCTION_ROLLBACK_AND_RECOVERY_RUNBOOK.md`.

### C2. Core Service Rollouts (`unified-backend`, `curriculum-server`, `curriculum-flow`)
- **Purpose:** Publish immutable Artifact Registry digests and roll out validated Cloud Run revisions via authoritative Cloud Build triggers.
- **Required Identity:** `curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com`
- **Proposed Execution Commands (Sequential Order):**
```bash
gcloud builds triggers run unified-backend-deploy --project=curious-subject-477114-e4 --region=europe-west1 --branch=main
gcloud builds triggers run curriculum-server-deploy --project=curious-subject-477114-e4 --region=europe-west1 --branch=main
gcloud builds triggers run curriculum-flow-deploy --project=curious-subject-477114-e4 --region=europe-west1 --branch=main
```
- **Note on `curriculum-scme-deploy`:** **DO NOT RUN** until `ADR-SCME-DB-001` is ratified and all 9 gates in `SCME_PRODUCTION_COMMISSIONING_CHECKLIST.md` pass.

---

## Batch D — Independent Post-Execution Verification

### D1. Private Internal-Ingress Probe (`unified-backend` & `curriculum-scme`)
- **Purpose:** Independently verify internal-only services over VPC with Google OIDC token without ever enabling public ingress.
- **Command (Run from VPC Bastion or Cloud Build Private Worker Pool):**
```bash
PRIVATE_CONNECTIVITY_PROBE_AUTHORIZED=true \
INTERNAL_SERVICE_BASE_URL="$(gcloud run services describe unified-backend --project=curious-subject-477114-e4 --region=europe-west1 --format='value(status.url)')" \
GOOGLE_OIDC_ID_TOKEN="$(gcloud auth print-identity-token --audiences="$(gcloud run services describe unified-backend --project=curious-subject-477114-e4 --region=europe-west1 --format='value(status.url)')")" \
npx tsx scripts/gcp-acceptance/verify-private-backend-connectivity.ts
```
- **Expected Result:** `status: "PASS_LIVE_VERIFIED"`, `internalIngressPreserved: true`, HTTP 200.

### D2. Confirm Ingress & Revision Integrity
```bash
gcloud run services describe unified-backend --project=curious-subject-477114-e4 --region=europe-west1 \
  --format="json(metadata.annotations.'run.googleapis.com/ingress',status.latestReadyRevisionName,status.traffic)"
```

---

## Batch E — Rollback and Recovery (Emergency Traffic Shift)

```bash
# Shift 100% traffic back to last known-good revision without weakening ingress or IAM:
gcloud run services update-traffic unified-backend \
  --project=curious-subject-477114-e4 \
  --region=europe-west1 \
  --to-revisions="<LAST_KNOWN_GOOD_REVISION>=100"
```
Capture build ID, revision names, probe results, and rollback audit timestamps in the CS-IIME execution ledger.
