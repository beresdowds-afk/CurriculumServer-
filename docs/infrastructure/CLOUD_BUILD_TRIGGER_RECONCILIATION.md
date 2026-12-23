# Curriculum Server — Cloud Build Trigger & Live GCP Reconciliation

**Document Status:** Authoritative Trigger Reconciliation (WP5 / WP8 / WP10)  
**GCP Project ID:** `curious-subject-477114-e4` (Project Number: `797788066041`)  
**Primary Region:** `europe-west1`  
**Repository:** `beresdowds-afk/CurriculumServer-`  
**Authoritative Developer Connect Link (Canonical — Reuse Without Duplicating):**  
`projects/curious-subject-477114-e4/locations/europe-west1/connections/curriculumserver-github/gitRepositoryLinks/curriculumserver-repo`

> **Honest Live-State Disclosure:** This implementation workspace does not have live `gcloud` credentials or network access to GCP APIs. All repository trigger specifications and YAML pipeline files below are verified directly against disk; live GCP trigger presence, activation status, and legacy trigger deletion remain **NOT VERIFIED / OPERATOR ACTION REQUIRED** until executed with operator credentials.

---

## 1. Authoritative Declarative Cloud Build Trigger Inventory (14 Active + 1 Blocked)

Zero duplicate triggers were created. All 14 active declarative triggers are reconciled across four non-overlapping trigger specification files:

| # | Spec File | Trigger Name | Pipeline File | Invocation & Branch | Service Account | Approval Gate | Replaces Legacy Workflow / Role |
|---|---|---|---|---|---|---|---|
| 1 | `validation-triggers.yaml` | `curriculum-pr-validation` | `deploy/cloud-build/validation.cloudbuild.yaml` | Pull Request (`^main$`, external comment gate) | `scme-build-validator` | Automatic (zero deploy/secret access) | `.github/workflows/ci.yml` |
| 2 | `validation-triggers.yaml` | `curriculum-main-validation` | `deploy/cloud-build/validation.cloudbuild.yaml` | Push (`^main$`) | `scme-build-validator` | Automatic (zero deploy/secret access) | `.github/workflows/ci.yml` |
| 3 | `validation-triggers.yaml` | `curriculum-manual-validation` | `deploy/cloud-build/validation.cloudbuild.yaml` | Manual (`refs/heads/main`, scoped) | `scme-build-validator` | Manual invocation | Targeted software/PG17 validation |
| 4 | `deployment-triggers.yaml` | `curriculum-server-deploy` | `deploy/cloud-build/deploy-curriculum-server.cloudbuild.yaml` | Push (`^main$`, path-filtered, zero PR) | `curriculum-ci-deployer` | Automatic post-validation (Decision 2) | `.github/workflows/deploy-curriculum-server.yml` |
| 5 | `deployment-triggers.yaml` | `curriculum-flow-deploy` | `deploy/cloud-build/deploy-curriculum-flow.cloudbuild.yaml` | Push (`^main$`, path-filtered, zero PR) | `curriculum-ci-deployer` | Automatic post-validation (Decision 2) | `.github/workflows/deploy-curriculum-flow.yml` |
| 6 | `deployment-triggers.yaml` | `unified-backend-deploy` | `deploy/cloud-build/deploy-unified-backend.cloudbuild.yaml` | Push (`^main$`, path-filtered, zero PR) | `curriculum-ci-deployer` | Automatic post-validation (Decision 2) | `.github/workflows/deploy-unified-backend.yml` |
| 7 | `deployment-triggers.yaml` | `curriculum-scme-deploy` | `deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml` | Push (`^main$`, path-filtered, zero PR) | `curriculum-ci-deployer` | `_SCME_COMMISSIONING_APPROVED` + 15-point gate | `.github/workflows/deploy-curriculum-scme.yml` |
| 8 | `privileged-execution-triggers.yaml` | `curriculum-csiime-governed-execution` | `deploy/cloud-build/csiime-governed-execution.cloudbuild.yaml` | Manual (`^main$` ONLY, zero PR) | `curriculum-ci-deployer` | **Mandatory (`approvalRequired: true`)** + PIAM | `.github/workflows/csiime-governed-execution.yml` (Tier B) |
| 9 | `privileged-execution-triggers.yaml` | `curriculum-csiime-destructive-decommission` | `deploy/cloud-build/csiime-destructive-decommission.cloudbuild.yaml` | Manual (`^main$` ONLY, zero PR) | `curriculum-ci-deployer` | **Mandatory (`approvalRequired: true`)** + PIAM + Destructive Token | `.github/workflows/csiime-governed-execution.yml` (Tier C) |
| 10 | `privileged-execution-triggers.yaml` | `curriculum-piam-governance-coordination` | `deploy/cloud-build/piam-governance-coordination.cloudbuild.yaml` | Manual (`^main$` ONLY, zero PR) | `scme-build-validator` | **Mandatory (`approvalRequired: true`)** | `.github/workflows/piam-human-in-the-loop.yml` |
| 11 | `privileged-execution-triggers.yaml` | `curriculum-provision-postgresql-databases` | `deploy/cloud-build/provision-postgresql-databases.cloudbuild.yaml` | Manual (`^main$` ONLY, zero PR) | `curriculum-ci-deployer` | **Mandatory (`approvalRequired: true`)** + `_DRY_RUN: "true"` default | `.github/workflows/provision-postgresql-databases.yml` |
| 12 | `shell-script-governance-triggers.yaml` | `shell-script-governance-pr-gate` | `deploy/cloud-build/shell-script-governance-audit.cloudbuild.yaml` | Pull Request (`^main$`, `*.sh` / governance paths) | `scme-build-validator` | Automatic read-only audit | Shell script governance PR gate |
| 13 | `shell-script-governance-triggers.yaml` | `shell-script-governance-scheduled-audit` | `deploy/cloud-build/shell-script-governance-audit.cloudbuild.yaml` | Manual / Cloud Scheduler (`0 3 * * *` UTC) | `scme-build-validator` | Scheduled read-only audit | Daily shell drift detection |
| 14 | `shell-script-governance-triggers.yaml` | `shell-script-controlled-execution` | `deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml` | Manual ONLY (single script, `_EXECUTE_LIVE: "false"`) | Governed execution SA | **Mandatory (`approvalRequired: true`)** + CS-IIME decision | Governed single-script execution |

### Explicitly Blocked Pending Registration (1)
| Spec File | Planned Trigger Name | Target Service | Status | Blocking Evidence |
|---|---|---|---|---|
| `deployment-triggers.yaml` | `curriculum-provisioning-agent-deploy` | `curriculum-provisioning-agent` | **BLOCKED** | Repository contains only in-process library `server/cipaAgentService.ts` — no standalone HTTP/worker entrypoint, no Dockerfile, no build script, no Cloud Run manifest. |

---

## 2. Reconciliation Against Documented Legacy Live GCP Triggers (`europe-west1`)

| Documented Legacy Console Trigger Name | Documented Trigger ID | Region | Current Disposition | Required Operator Action | Live Status |
|---|---|---|---|---|---|
| `cloudrun-curriculumserver--git2-europe-west1-beresdowds-afk-vtw` | `b6347245-d736-4a70-a081-0aed979d91bf` | `europe-west1` | **OBSOLETE — DELETE IN STAGE C** | Delete completely after verifying `curriculum-server-deploy` | `NOT VERIFIED` |
| `cloudrun-curriculum-server-git-africa-south1-east-forte-fabrhfg` | `b3b8f0e8-c106-427d-813d-5696d83a300d` | `europe-west1` | **OBSOLETE — DELETE IN STAGE C** | Delete completely (wrong regional target) | `NOT VERIFIED` |
| `cloudrun-curriculum-flow-europe-west1-beresdowds-afk-Curricucdh` | (Console-generated) | `europe-west1` | **SUPERSEDED ON CUTOVER** | Disable/delete after `curriculum-flow-deploy` passes first main-branch run | `NOT VERIFIED` |
| `cloudrun-curriculum-backend-europe-west1-beresdowds-afk-Currcyv` | (Console-generated) | `europe-west1` | **SUPERSEDED ON CUTOVER** | Disable/delete after `unified-backend-deploy` passes first main-branch run | `NOT VERIFIED` |
| `cloudrun-curriculum-provisioning-agent-europe-west1-beresdowami` | (Console-generated) | `europe-west1` | **HOLD** | Keep disabled/held until standalone provisioning-agent entrypoint & Dockerfile exist | `NOT VERIFIED` |

---

## 3. Out-of-Scope / Protected Resources (Never Modified by App Deploy Triggers)

- **Obsolete / misnamed service excluded**: `curriculumflow`
- **Unrelated Cloud Run workloads excluded**: `curriculum-billing-payments`, `curriculum-payment-provider-provisioner`
- **Secret Manager resources (never treated as Cloud Run services)**: `curriculum-scme-storage-vault-keys`, `curriculum-scme-storage-vault-active-key-id`, `curriculum-postgres-runtime-url`, `curriculum-postgres-migration-url`, `curriculum-control-plane-secret`, `scme-*`

---

## 4. Operator Verification & Cutover Commands (Run in Authorized GCP Shell)

```bash
# 1. Inspect current live triggers in both global and europe-west1
gcloud builds triggers list --project=curious-subject-477114-e4 --region=global --format="table(name,id,disabled,filename,serviceAccount)"
gcloud builds triggers list --project=curious-subject-477114-e4 --region=europe-west1 --format="table(name,id,disabled,filename,serviceAccount)"

# 2. Verify canonical Developer Connect GitHub link (reuse; do NOT create duplicates)
gcloud developer-connect connections git-repository-links describe curriculumserver-repo \
  --connection=curriculumserver-github \
  --location=europe-west1 \
  --project=curious-subject-477114-e4

# 3. Stage C removal of confirmed obsolete legacy triggers (requires explicit operator approval)
gcloud builds triggers delete b6347245-d736-4a70-a081-0aed979d91bf \
  --project=curious-subject-477114-e4 --region=europe-west1
gcloud builds triggers delete b3b8f0e8-c106-427d-813d-5696d83a300d \
  --project=curious-subject-477114-e4 --region=europe-west1

# 4. Verify native Cloud Build approvalConfig on all privileged triggers after creation
for trig in \
  curriculum-csiime-governed-execution \
  curriculum-csiime-destructive-decommission \
  curriculum-piam-governance-coordination \
  curriculum-provision-postgresql-databases \
  shell-script-controlled-execution; do
  gcloud builds triggers describe "$trig" \
    --project=curious-subject-477114-e4 \
    --region=europe-west1 \
    --format="value(name,approvalConfig.approvalRequired,serviceAccount)"
done
```
