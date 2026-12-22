# GCP API Requirements & Enablement Inventory

**Project:** `curious-subject-477114-e4` (Project Number: `797788066041`)  
**Region:** `europe-west1`  
**Machine-Readable Inventory:** `docs/production-readiness/gcp-api-inventory.json`  
**Read-Only Live Verifier:** `npx tsx scripts/gcp-acceptance/verify-live-gcp-readonly.ts`

> **Verification Boundary:** Repository inspection alone cannot establish live GCP API enablement. Every live enablement status below is recorded as `LIVE_STATUS_UNKNOWN` and every functional check as `LIVE_FUNCTIONAL_UNVERIFIED` until the authorized GCP operator runs the read-only verification script against `curious-subject-477114-e4`.

---

## 1. Comprehensive GCP API Inventory

| Seq | API Service Name | Class | Repo Status | Live Enablement | Live Functional | Primary Identities | Dependencies |
| :-: | :--- | :---: | :---: | :---: | :---: | :--- | :--- |
| 1 | `cloudresourcemanager.googleapis.com` | Mandatory | `REPOSITORY_DECLARED` | `LIVE_STATUS_UNKNOWN` | `LIVE_FUNCTIONAL_UNVERIFIED` | `curriculum-infra-provisioner`, `project-factory` | None |
| 1 | `serviceusage.googleapis.com` | Mandatory | `REPOSITORY_DECLARED` | `LIVE_STATUS_UNKNOWN` | `LIVE_FUNCTIONAL_UNVERIFIED` | `curriculum-infra-provisioner`, `curriculum-ci-deployer` | `cloudresourcemanager` |
| 1 | `cloudbilling.googleapis.com` | Mandatory | `REPOSITORY_DECLARED` | `LIVE_STATUS_UNKNOWN` | `LIVE_FUNCTIONAL_UNVERIFIED` | `project-factory`, `curriculum-infra-provisioner` | `cloudresourcemanager` |
| 2 | `iam.googleapis.com` | Mandatory | `REPOSITORY_DECLARED` | `LIVE_STATUS_UNKNOWN` | `LIVE_FUNCTIONAL_UNVERIFIED` | `curriculum-ci-deployer`, `curriculum-infra-provisioner` | `cloudresourcemanager` |
| 2 | `iamcredentials.googleapis.com` | Mandatory | `REPOSITORY_DECLARED` | `LIVE_STATUS_UNKNOWN` | `LIVE_FUNCTIONAL_UNVERIFIED` | `backend-runtime`, `cs/cf-frontend-runtime`, `curriculum-ci-deployer` | `iam` |
| 2 | `logging.googleapis.com` | Mandatory | `REPOSITORY_DECLARED` | `LIVE_STATUS_UNKNOWN` | `LIVE_FUNCTIONAL_UNVERIFIED` | All runtime & CI SAs | None |
| 3 | `cloudbuild.googleapis.com` | Mandatory | `REPOSITORY_DECLARED` | `LIVE_STATUS_UNKNOWN` | `LIVE_FUNCTIONAL_UNVERIFIED` | `curriculum-ci-deployer`, `scme-build-validator`, `curriculum-script-executor` | `iam`, `logging` |
| 3 | `artifactregistry.googleapis.com` | Mandatory | `REPOSITORY_DECLARED` | `LIVE_STATUS_UNKNOWN` | `LIVE_FUNCTIONAL_UNVERIFIED` | `curriculum-ci-deployer`, `scme-build-validator` | `iam` |
| 3 | `secretmanager.googleapis.com` | Mandatory | `REPOSITORY_DECLARED` | `LIVE_STATUS_UNKNOWN` | `LIVE_FUNCTIONAL_UNVERIFIED` | `backend-runtime`, `scme-runtime`, `curriculum-migration-worker` | `iam` |
| 3 | `cloudkms.googleapis.com` | Mandatory | `REPOSITORY_DECLARED` | `LIVE_STATUS_UNKNOWN` | `LIVE_FUNCTIONAL_UNVERIFIED` | `backend-runtime`, `scme-runtime` | `iam` |
| 4 | `compute.googleapis.com` | Mandatory | `REPOSITORY_DECLARED` | `LIVE_STATUS_UNKNOWN` | `LIVE_FUNCTIONAL_UNVERIFIED` | `curriculum-infra-provisioner` | `serviceusage` |
| 4 | `vpcaccess.googleapis.com` | Mandatory | `REPOSITORY_DECLARED` | `LIVE_STATUS_UNKNOWN` | `LIVE_FUNCTIONAL_UNVERIFIED` | `cs/cf-frontend-runtime`, `backend-runtime` | `compute` |
| 4 | `run.googleapis.com` | Mandatory | `REPOSITORY_DECLARED` | `LIVE_STATUS_UNKNOWN` | `LIVE_FUNCTIONAL_UNVERIFIED` | `curriculum-ci-deployer`, all runtime SAs | `artifactregistry`, `iam` |
| 4 | `storage.googleapis.com` | Mandatory | `REPOSITORY_DECLARED` | `LIVE_STATUS_UNKNOWN` | `LIVE_FUNCTIONAL_UNVERIFIED` | `backend-runtime`, `curriculum-infra-provisioner` | `iam` |
| 4 | `sqladmin.googleapis.com` | Conditional | `REPOSITORY_DECLARED` | `LIVE_STATUS_UNKNOWN` | `LIVE_FUNCTIONAL_UNVERIFIED` | `scme-runtime` (if ADR Option B), `curriculum-infra-provisioner` | `compute`, `servicenetworking` |
| 5 | `aiplatform.googleapis.com` | Mandatory | `REPOSITORY_DECLARED` | `LIVE_STATUS_UNKNOWN` | `LIVE_FUNCTIONAL_UNVERIFIED` | `backend-runtime` -> `ais-gemini-key-896645ef4fc7445` | `iamcredentials` |
| 5 | `monitoring.googleapis.com` | Mandatory | `REPOSITORY_DECLARED` | `LIVE_STATUS_UNKNOWN` | `LIVE_FUNCTIONAL_UNVERIFIED` | `backend-runtime`, `scme-runtime` | `logging` |
| 6 | `workflows.googleapis.com` | Conditional | `REPOSITORY_NOT_DECLARED` | `LIVE_STATUS_UNKNOWN` | `LIVE_FUNCTIONAL_UNVERIFIED` | `provisioning-orchestrator` (blocked until component contracts approved) | `run`, `iam` |

---

## 2. Read-Only Live Verification Command (Operator Batch A)

```bash
# Inspect enabled APIs without mutating project state:
GCP_LIVE_READONLY_AUTHORIZED=true npx tsx scripts/gcp-acceptance/verify-live-gcp-readonly.ts
```

## 3. Approval-Required Enablement Plan (Only for `LIVE_DISABLED_VERIFIED` Mandatory APIs)

Enabling missing GCP APIs in production requires CS-IIME plan + PIAM authorization + human approval. Never enable `workflows.googleapis.com` until the 4 provisioning component runtime contracts are ratified.
