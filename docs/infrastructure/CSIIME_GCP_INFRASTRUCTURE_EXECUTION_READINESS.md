# Curriculum Server — CS-IIME GCP Infrastructure Execution Readiness Report

**Repository:** `beresdowds-afk/CurriculumServer-`  
**GCP Project ID:** `curious-subject-477114-e4`  
**GCP Project Number:** `797788066041`  
**Primary Region:** `europe-west1`  
**Authoritative CI/CD & Execution Control Plane:** Google Cloud Build (GitHub Actions permanently retired)  
**Central Curriculum Server Database Authority:** Supabase PostgreSQL (Cloud SQL strictly reserved for standalone school instances or explicitly approved organization projects)  
**Secrets & Cryptography Authority:** CS-SCME (`curriculum-scme` / `scme-runtime`)  

---

## 1. Honest Execution & Readiness Classifications (Section 3)

Every component and remaining operational step is classified strictly using the authoritative readiness taxonomy:

| Capability / Component | Classification | Evidence / Operational Reality |
|---|---|---|
| 12-Domain GCP Infrastructure Capability Registry (`server/csiime/gcpCapabilityRegistry.ts`) | `CODE_IMPLEMENTED` | Unit & integration tested; fail-closed unknown-capability rejection, Supabase & SCME boundary enforcement verified. |
| 16-State GCP Infrastructure Execution, Reconciliation & Rollback Service (`server/csiime/gcpInfrastructureExecutionService.ts`) | `CODE_IMPLEMENTED` | All 16 states, 5 reconciliation outcomes, idempotency, failure classification, and PIAM-gated rollback verified with mocked GCP/Cloud Build/PIAM. |
| 12 Modular GCP Execution Adapters A–L (`server/csiime/gcpDomainAdapters.ts` + `server/csiime/gcpResourceAdapters.ts`) | `CODE_IMPLEMENTED` | All 12 adapters implemented over official `https://*.googleapis.com` REST APIs; mocked transport tests pass. Live GCP execution requires authenticated credentials. |
| Cloud Build Contract Parity (`deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml`, `deploy/cloud-build/shell-script-governance-triggers.yaml`) | `CODE_IMPLEMENTED` | `_INFRASTRUCTURE_PLAN_SHA256` and `_CAPABILITY_ID` added backward-compatibly and validated fail-closed. |
| Dedicated `curriculum-infra-provisioner` IAM Specification (`server/csiime/iamSpecificationRegistry.ts`) | `CODE_IMPLEMENTED` | Least-privilege grant specs registered (`liveBindingVerified: false`); passes `validateIamSpecificationRegistry()`. |
| Gemini Advisory Guardrails (`server/csiime/jitAndAdvisoryGovernance.ts`) | `CODE_IMPLEMENTED` | Hard guardrails enforce advisory-only boundary on `ais-gemini-key-896645ef4fc7445@797788066041.iam.gserviceaccount.com`. |
| PIAM-Controlled JIT Authorization Orchestrator (`server/csiime/jitAndAdvisoryGovernance.ts`) | `REQUIRES_IAM_AUTHORIZATION` | Code implements 9-stage JIT planning, IAM Condition command generation, and audit persistence (`liveJitOperational: false` until live GCP IAM binding/expiry/revocation is verified). |
| Live GCP Service Account Creation (`curriculum-infra-provisioner`) | `REQUIRES_GCP_CONFIGURATION` | Must be created by an authorized GCP IAM administrator in project `curious-subject-477114-e4` after human approval. |
| Live Least-Privilege IAM Bindings for `curriculum-infra-provisioner` | `REQUIRES_IAM_AUTHORIZATION` | Requires human approval + GCP IAM administrator execution (zero `roles/owner` or `roles/editor`). |
| Live Cloud Build Trigger Synchronization (`shell-script-controlled-execution`) | `REQUIRES_GCP_CONFIGURATION` | Live Cloud Build trigger in `europe-west1` must be verified/updated to include `approvalConfig.approvalRequired=true` and new substitutions. |
| Live PIAM Service Connectivity & Production Approval Verification | `REQUIRES_LIVE_VALIDATION` | External PIAM verifier fails closed (`UnavailablePiamVerificationAdapter`) when unconfigured; live authenticated test required in GCP environment. |
| Live End-to-End GCP Read-Only & Controlled Mutation Acceptance Run | `REQUIRES_LIVE_VALIDATION` | Cannot be performed from AI Studio sandbox; requires authenticated GCP execution via Cloud Build. |
| Standalone School Cloud SQL Provisioning | `REQUIRES_HUMAN_APPROVAL` | Requires explicit standalone school contract, PIAM authorization, independent human approval, and temporary JIT IAM elevation. |

---

## 2. Stage 1–13 Implementation Summary (Section 24 Fields A–M)

- **A. Repository Inspection Findings:** Reused existing `server/csiime/authorizationGovernance.ts`, `server/csiime/piamGovernanceBridge.ts`, `server/csiime/shellScriptGovernanceService.ts`, `server/csiime/cloudBuildSubmissionAdapter.ts`, `server/csiime/gcpResourceAdapters.ts`, `server/csiime/iamSpecificationRegistry.ts`, and `server/csiime/ledgerRepository.ts`. Added only genuinely missing components: central 12-domain capability registry, Networking/KMS/Logging/Monitoring adapters, 16-state GCP infrastructure execution/reconciliation/rollback service, Gemini advisory guardrails, PIAM JIT orchestrator, `curriculum-infra-provisioner` IAM spec, and `/api/v1/csiime/gcp-execution/*` routes.
- **B. Implemented Architecture & Services:**
  - `server/csiime/gcpCapabilityRegistry.ts`
  - `server/csiime/gcpDomainAdapters.ts`
  - `server/csiime/gcpInfrastructureExecutionService.ts`
  - `server/csiime/jitAndAdvisoryGovernance.ts`
  - `server/csiime/iamSpecificationRegistry.ts` (extended)
  - `server/csiime/gcpResourceAdapters.ts` (allowlisted `logging.googleapis.com`, `monitoring.googleapis.com`)
  - `server/csiime/routes.ts` (mounted 11 platform-admin-only `/gcp-execution/*` endpoints)
- **C. Capability Registry Coverage:** All 12 required GCP domains covered with read-only inspection capabilities first (`gcp.iam.inspect`, `gcp.cloudbuild.inspect`, `gcp.cloudrun.inspect`, `gcp.artifact_registry.inspect`, `gcp.compute.inventory.inspect`, `gcp.cloudsql.inspect`, `gcp.networking.inspect`, `gcp.secret_manager.metadata.inspect`, `gcp.kms.metadata.inspect`, `gcp.storage.inspect`, `gcp.logging.inspect`, `gcp.monitoring.inspect`) plus PIAM/human-approval-gated mutating capabilities.
- **D. PIAM & Human Approval Enforcement:** Composes existing `CsIimePiamGovernanceAdapter` + `PiamVerificationAdapter` (zero competing authorization engine). Fails closed when PIAM is unavailable; invalidates approval on plan-hash modification; blocks AI self-approval and same-principal self-approval; requires independent human approval for privileged/destructive/IAM/WIF/new-infra/standalone-school mutations.
- **E. Cloud Shell Governance Service Gateway:** Composes `ShellScriptGovernanceService` for script baseline classification, SHA-256 verification, and eligibility enforcement prior to Cloud Build dispatch.
- **F. 12 Modular GCP Adapters (A–L):** Uniform `GcpDomainExecutionAdapter` contract covering Project Inventory (A), IAM Inspection (B), Cloud Build Submission (C), Cloud Build Monitoring (D), Artifact Registry (E), Cloud Run (F), Cloud SQL (G), Networking VPC/Subnet/Connector (H), Secret Manager Metadata-Only (I), KMS Metadata-Only (J), Cloud Storage (K), and Logging & Monitoring (L).
- **G. Cloud Build Execution Integration:** `deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml` and `deploy/cloud-build/shell-script-governance-triggers.yaml` updated with `_INFRASTRUCTURE_PLAN_SHA256` and `_CAPABILITY_ID` while preserving full backward compatibility.
- **H. Execution Identity & IAM Governance:** Dedicated `curriculum-infra-provisioner@curious-subject-477114-e4.iam.gserviceaccount.com` least-privilege specification registered with zero `roles/owner`, `roles/editor`, `roles/iam.securityAdmin`, or SCME secret/KMS decrypt access.
- **I. Gemini Advisory & JIT IAM Controls:** `ais-gemini-key-896645ef4fc7445@797788066041.iam.gserviceaccount.com` is strictly advisory; 9-stage JIT authorization orchestrator prepares time-bounded `request.time` IAM Condition commands and keeps `liveJitOperational: false`.
- **J. SCME & Supabase Database Boundaries:** Secret Manager adapter blocks `:access` and redacts sensitive fields; KMS adapter is metadata-only; Cloud SQL capability & adapter reject central Curriculum Server Supabase replacement; SQL migrations `001–090` are untouched.
- **K. Reconciliation, Failure Handling & Rollback:** Cloud Build `SUCCESS` transitions only to `EXECUTED`; independent post-execution reconciliation returns `VERIFIED`, `VERIFICATION_FAILED`, `PARTIALLY_APPLIED`, `STATE_DRIFT_DETECTED`, or `RECONCILIATION_REQUIRED`. Destructive/privileged operations require upfront `recoveryStrategy`; rollbacks never auto-execute and require independent PIAM human approval.
- **L. Automated Test Evidence:** Unit, integration, and all 13 mandatory Security Negative Tests in `server/csiime/gcpInfrastructureExecution.test.ts` (mocked transport/PIAM/Cloud Build — zero live GCP mutations).
- **M. Outstanding Live GCP Prerequisites:** Detailed in Sections 3 and 4 below.

---

## 3. Live GCP Administrative Action Specifications (Section 21 — 12-Field Format)

Read-only inspection commands are strictly separated from gated mutation commands. Execute inspection commands first before requesting human approval for any mutation.

### Action 1 — Inspect Project APIs, Service Accounts & Existing Cloud Build Triggers (Read-Only)
1. **Action ID:** `GCP-ADMIN-001`
2. **Classification:** `REQUIRES_LIVE_VALIDATION`
3. **Target GCP Project:** `curious-subject-477114-e4` (`797788066041`, `europe-west1`)
4. **Target Resource:** Project APIs, IAM policy, service accounts, Cloud Build triggers
5. **Purpose:** Establish live baseline inventory of existing service accounts, enabled APIs, and Cloud Build trigger protection before any mutation (adopt-before-create).
6. **Required Operator Role:** `roles/viewer` + `roles/iam.securityReviewer` + `roles/cloudbuild.builds.viewer`
7. **Human Approval Required:** No (strictly read-only inspection)
8. **Read-Only Inspection Commands:**
```bash
gcloud services list --enabled --project=curious-subject-477114-e4
gcloud iam service-accounts list --project=curious-subject-477114-e4
gcloud projects get-iam-policy curious-subject-477114-e4 --format=json
gcloud builds triggers list --project=curious-subject-477114-e4 --region=europe-west1
```
9. **Gated Mutation Commands:** None (read-only action).
10. **Verification Procedure:** Confirm output lists enabled Google Cloud APIs (`cloudbuild.googleapis.com`, `run.googleapis.com`, `artifactregistry.googleapis.com`, `iam.googleapis.com`, `secretmanager.googleapis.com`, `cloudkms.googleapis.com`, `logging.googleapis.com`, `monitoring.googleapis.com`), existing runtime/Cloud Build SAs, and whether `curriculum-infra-provisioner` already exists.
11. **Rollback Procedure:** N/A (read-only).
12. **Audit Evidence Capture:** Store JSON command outputs under the change ticket / CS-IIME pre-execution baseline archive (never store OAuth tokens).

### Action 2 — Create Dedicated `curriculum-infra-provisioner` Service Account & Least-Privilege Permanent Bindings
1. **Action ID:** `GCP-ADMIN-002`
2. **Classification:** `REQUIRES_GCP_CONFIGURATION` / `REQUIRES_IAM_AUTHORIZATION` / `REQUIRES_HUMAN_APPROVAL`
3. **Target GCP Project:** `curious-subject-477114-e4`
4. **Target Resource:** `projects/curious-subject-477114-e4/serviceAccounts/curriculum-infra-provisioner@curious-subject-477114-e4.iam.gserviceaccount.com`
5. **Purpose:** Provision the dedicated CS-IIME GCP infrastructure execution identity with strictly least-privilege roles (zero `roles/owner`, `roles/editor`, `roles/iam.securityAdmin`, or SCME secret-value/KMS-decrypt access).
6. **Required Operator Role:** `roles/iam.serviceAccountAdmin` + `roles/resourcemanager.projectIamAdmin`
7. **Human Approval Required:** Yes (independent PIAM human approval required before running mutation commands).
8. **Read-Only Inspection Commands:**
```bash
gcloud iam service-accounts describe \
  curriculum-infra-provisioner@curious-subject-477114-e4.iam.gserviceaccount.com \
  --project=curious-subject-477114-e4
gcloud projects get-iam-policy curious-subject-477114-e4 \
  --flatten="bindings[].members" \
  --filter="bindings.members:curriculum-infra-provisioner@"
```
9. **Gated Mutation Commands (execute ONLY after Action 1 + independent human approval):**
```bash
gcloud iam service-accounts create curriculum-infra-provisioner \
  --project=curious-subject-477114-e4 \
  --display-name="CS-IIME Least-Privilege GCP Infrastructure Provisioner"

for ROLE in \
  roles/cloudbuild.builds.editor \
  roles/logging.viewer \
  roles/logging.logWriter \
  roles/monitoring.viewer \
  roles/secretmanager.viewer \
  roles/cloudkms.viewer; do
  gcloud projects add-iam-policy-binding curious-subject-477114-e4 \
    --member="serviceAccount:curriculum-infra-provisioner@curious-subject-477114-e4.iam.gserviceaccount.com" \
    --role="${ROLE}"
done
```
10. **Verification Procedure:** Re-run the read-only `get-iam-policy` command in item 8 and verify ZERO `roles/owner`, `roles/editor`, `roles/secretmanager.secretAccessor`, or `roles/cloudkms.cryptoKeyEncrypterDecrypter` bindings exist on `curriculum-infra-provisioner`.
11. **Rollback Procedure:** Remove each bound role using `gcloud projects remove-iam-policy-binding` and disable/delete the service account if decommissioned.
12. **Audit Evidence Capture:** Record PIAM approval ID, operator identity, Cloud Audit Log entry ID, and post-change `get-iam-policy` verification snapshot.

### Action 3 — Synchronize Cloud Build Controlled Execution Trigger with Manual Approval Gate
1. **Action ID:** `GCP-ADMIN-003`
2. **Classification:** `REQUIRES_GCP_CONFIGURATION` / `REQUIRES_HUMAN_APPROVAL`
3. **Target GCP Project:** `curious-subject-477114-e4` (`europe-west1`)
4. **Target Resource:** `projects/curious-subject-477114-e4/locations/europe-west1/triggers/shell-script-controlled-execution`
5. **Purpose:** Ensure the live Cloud Build trigger points to `deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml`, enforces `approvalConfig.approvalRequired=true`, and accepts `_INFRASTRUCTURE_PLAN_SHA256` and `_CAPABILITY_ID`.
6. **Required Operator Role:** `roles/cloudbuild.builds.editor` (trigger admin)
7. **Human Approval Required:** Yes.
8. **Read-Only Inspection Commands:**
```bash
gcloud builds triggers describe shell-script-controlled-execution \
  --project=curious-subject-477114-e4 \
  --region=europe-west1
```
9. **Gated Mutation Commands (execute ONLY after human approval):**
```bash
gcloud builds triggers import \
  --project=curious-subject-477114-e4 \
  --region=europe-west1 \
  --source=deploy/cloud-build/shell-script-governance-triggers.yaml
```
10. **Verification Procedure:** Run `gcloud builds triggers describe shell-script-controlled-execution --region=europe-west1 --project=curious-subject-477114-e4` and confirm `approvalConfig.approvalRequired: true` and `filename: deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml`.
11. **Rollback Procedure:** Restore prior trigger YAML export captured before mutation.
12. **Audit Evidence Capture:** Store before/after trigger JSON descriptions and PIAM approval reference in CS-IIME audit evidence.

### Action 4 — Validate Live PIAM-Controlled JIT IAM Condition Elevation & Revocation Lifecycle
1. **Action ID:** `GCP-ADMIN-004`
2. **Classification:** `REQUIRES_IAM_AUTHORIZATION` / `REQUIRES_LIVE_VALIDATION` / `REQUIRES_HUMAN_APPROVAL`
3. **Target GCP Project:** `curious-subject-477114-e4`
4. **Target Resource:** Conditional IAM binding on `curriculum-infra-provisioner@curious-subject-477114-e4.iam.gserviceaccount.com`
5. **Purpose:** Prove end-to-end live time-bounded IAM Condition grant, execution binding, automatic expiry / explicit revocation, and zero residual permissions before marking `liveJitOperational=true`.
6. **Required Operator Role:** `roles/resourcemanager.projectIamAdmin`
7. **Human Approval Required:** Yes (independent human approver != requester != AI agent).
8. **Read-Only Inspection Commands:**
```bash
gcloud projects get-iam-policy curious-subject-477114-e4 \
  --flatten="bindings[]" \
  --filter="bindings.members:curriculum-infra-provisioner@ AND bindings.condition:*"
```
9. **Gated Mutation Commands:** Use the exact `grantCommandSpec` and `revocationCommandSpec` emitted by `POST /api/v1/csiime/gcp-execution/jit/plan` for a 15-minute non-destructive test window (e.g., `roles/artifactregistry.reader` with `request.time < timestamp(...)`), then execute `revocationCommandSpec` immediately upon verification.
10. **Verification Procedure:** Run `verifyRevocationCommandSpec` and confirm zero conditional bindings remain.
11. **Rollback Procedure:** Execute `revocationCommandSpec` immediately.
12. **Audit Evidence Capture:** Attach `jitGrantId`, PIAM approval ID, `get-iam-policy` snapshots before/during/after revocation, and CS-IIME ledger audit event ID.

---

## 4. Production Integration Acceptance Plan (Section 25)

Execute strictly in order inside an authenticated GCP operator environment (never from an unauthenticated sandbox):

1. **Stage A — Read-Only Baseline Verification:** Run Action 1 (`GCP-ADMIN-001`) and execute `npx tsx scripts/cloudbuild/test-cloud-build-connectivity.ts --mode=live` to confirm live Cloud Build API authentication and trigger protection.
2. **Stage B — PIAM Health & Fail-Closed Confirmation:** Call `GET /api/v1/csiime/health/piam` and verify authenticated PIAM reachability; confirm unapproved requests to `POST /api/v1/csiime/gcp-execution/operations` return `403 BLOCKED`.
3. **Stage C — Read-Only 12-Domain Adapter Verification:** Execute read-only inspection capabilities across all 12 domains (`gcp.*.inspect`) against `curious-subject-477114-e4` and confirm `VERIFIED -> COMPLETED` with zero secret payloads in logs or responses.
4. **Stage D — Controlled Non-Destructive Cloud Build Validation Run:** Submit a `VALIDATION` operation through `POST /api/v1/csiime/gcp-execution/operations`, capture the live `cloudBuildBuildId`, poll `/monitor` until `EXECUTED`, then run `/reconcile` to verify independent `VERIFIED -> COMPLETED` promotion and tamper-evident audit chain integrity.
5. **Stage E — JIT IAM Elevation & Revocation Drill:** Complete Action 4 (`GCP-ADMIN-004`) for a short-lived conditional grant and verify zero residual bindings before enabling JIT elevation for standalone school provisioning.
6. **Stage F — Sign-Off Gate:** Promote from `REQUIRES_LIVE_VALIDATION` to production operational status ONLY when Stages A–E pass with archived Cloud Audit Logs, Cloud Build logs, and verified CS-IIME ledger chain evidence.
