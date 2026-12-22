# Phase 4.4 — Cloud Build Controlled Execution Acceptance

**Project:** Curriculum Server (`beresdowds-afk/CurriculumServer-`)  
**Target GCP Project:** `curious-subject-477114-e4` (`797788066041`, `europe-west1`)  
**Controlled Execution Pipeline:** `deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml`  
**Audit Pipeline:** `deploy/cloud-build/shell-script-governance-audit.cloudbuild.yaml`  
**Trigger Definitions:** `deploy/cloud-build/shell-script-governance-triggers.yaml`, `deploy/cloud-build/privileged-execution-triggers.yaml`  
**Submission & Execution Adapters:** `server/csiime/cloudBuildSubmissionAdapter.ts`, `server/csiime/cloudBuildExecutionAdapter.ts`

---

## 1. Execution Contract Binding Verification

Every submission from CS-IIME to Google Cloud Build binds all 10 mandatory contract fields (verified in `GoogleCloudBuildSubmissionAdapter.submitGovernedBuild()` and `ShellScriptGovernanceService.submitControlledCloudBuildExecution()`):

| # | Required Contract Field (Section 10) | Bound Substitution / Payload Field | Fail-Closed Guard |
| :-: | :--- | :--- | :--- |
| 1 | Operation ID | `executionId` / `requestId` | Required non-empty; idempotency-checked |
| 2 | CS-IIME Decision ID | `_CSIIME_DECISION_ID` | Rejects missing with `MISSING_GOVERNANCE_DECISION` |
| 3 | PIAM Approval Reference | `_APPROVAL_REF` + `piamAuthorizationId` | Rejects missing/expired/revoked (`MISSING_HUMAN_APPROVAL`, `EXPIRED_PIAM_AUTHORIZATION`) |
| 4 | Script Path (or Immutable Plan Spec) | `_SCRIPT_PATH` / `_CAPABILITY_ID` | Single explicit repo `.sh` path or registered capability ID |
| 5 | SHA-256 Hash | `_SCRIPT_SHA256` / `_INFRASTRUCTURE_PLAN_SHA256` | Exact 64-char hex match against live file & approved baseline |
| 6 | Target GCP Project | `_PROJECT_ID` | Strictly allowlisted (`curious-subject-477114-e4` or approved customer project) |
| 7 | Target Resource | `_TARGET_SCOPE` | Bound to PIAM approval and validated by domain adapter |
| 8 | Execution Identity | `_EXECUTION_IDENTITY` / `serviceAccount` | Rejects forbidden runtime/legacy/default SAs (`INVALID_BUILD_SERVICE_ACCOUNT`) |
| 9 | Permitted Operation | `_OPERATION` | Validated against capability & script policy |
| 10 | Execution Parameters | Canonical plan hash + validated substitutions | Unapproved config paths rejected (`UNAPPROVED_BUILD_CONFIG`) |

---

## 2. Fail-Closed Pipeline & Anti-Arbitrary-Execution Guarantees

Static inspection and test verification of `deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml` confirm:
- `_EXECUTE_LIVE` defaults strictly to `'false'` (dry-run / verification fail-closed).
- Build Step 1 independently recomputes the live repository script SHA-256 inside the Cloud Build workspace and aborts if it differs from `_SCRIPT_SHA256` or `scripts/governance/reviewed-script-baseline.json`.
- Build Step 1 rejects batch/wildcard syntax, path traversal, overlap-blocked scripts (`deploy/deploy-central-curriculum-textbook-databases.sh`), and composite batch scripts (`scripts/textbook-db/textbook-system-install.sh`).
- Callers cannot inject arbitrary shell commands or substitute an unapproved Cloud Build YAML (`APPROVED_CLOUD_BUILD_CONFIGS` allowlist).
- Privileged triggers in `deploy/cloud-build/privileged-execution-triggers.yaml` and `shell-script-governance-triggers.yaml` declare `approvalConfig.approvalRequired: true`, `manualTrigger: true`, `approvedBranch: ^main$`, and zero PR triggers.

---

## 3. Mandatory 14-Case Controlled Execution Test Matrix

Executed across `server/verification/stage4OperationalAcceptance.test.ts` (`Stage 4.4`, `Stage 4.5 / 4.7 / 4.8`) and `server/csiime/gcpInfrastructureExecution.test.ts` using mocked Cloud Build v1 API clients (`REPOSITORY_MOCKED_ACCEPTANCE`):

| # | Test Case (Section 10) | Mocked Test Result | Live Cloud Build Status | Observed Behavior / Error Code |
| :-: | :--- | :--- | :--- | :--- |
| 1 | Valid execution request | **PASS** | `BLOCKED` | Accepted, bound substitutions verified, transitions to `SUBMITTED` with `cloudBuildId` captured. |
| 2 | Missing decision ID | **PASS** | `BLOCKED` | Rejected fail-closed (`MISSING_GOVERNANCE_DECISION`). |
| 3 | Invalid approval | **PASS** | `BLOCKED` | Rejected fail-closed (`MISSING_HUMAN_APPROVAL` / PIAM `DENIED`). |
| 4 | Changed script hash | **PASS** | `BLOCKED` | Rejected fail-closed (`INVALID_SCRIPT_HASH` / `SCRIPT_CONTENT_DRIFT_DETECTED`). |
| 5 | Wrong target project | **PASS** | `BLOCKED` | Rejected fail-closed (`INVALID_TARGET_PROJECT`). |
| 6 | Wrong target resource | **PASS** | `BLOCKED` | Rejected fail-closed by domain adapter & PIAM target binding (`REJECTED`). |
| 7 | Unauthorised execution identity | **PASS** | `BLOCKED` | `vertex-express` / runtime SAs rejected (`INVALID_BUILD_SERVICE_ACCOUNT`). |
| 8 | Replayed request | **PASS** | `BLOCKED` | Duplicate `idempotencyKey` rejected (`DUPLICATE_EXECUTION_REQUEST`, HTTP 409). |
| 9 | Expired approval | **PASS** | `BLOCKED` | Past `piamAuthorizationExpiresAt` rejected (`EXPIRED_PIAM_AUTHORIZATION`). |
| 10 | Revoked approval | **PASS** | `BLOCKED` | Authoritative PIAM revocation blocks submission; `runTrigger` invoked 0 times. |
| 11 | Cloud Build submission failure | **PASS** | `BLOCKED` | API 502/503 transitions operation to `FAILED` with retryable `CLOUD_BUILD_FAILURE` assessment and audit record. |
| 12 | Cloud Build execution failure | **PASS** | `BLOCKED` | `status: FAILURE` transitions mutating operation to `FAILED -> ROLLBACK_REQUIRED` requiring reconciliation & PIAM rollback approval. |
| 13 | Successful execution | **PASS** | `BLOCKED` | `status: SUCCESS` transitions ONLY to `EXECUTED` (`verificationStatus: PENDING`, `infrastructureVerified: false`) — NEVER directly to `COMPLETED`. |
| 14 | Result reporting / verification failure | **PASS** | `BLOCKED` | Unreachable/mismatched post-execution readback transitions to `VERIFICATION_FAILED` or `ROLLBACK_REQUIRED` with `RECONCILIATION_REQUIRED` and audit linkage to original decision & approval. |

---

## 4. Remaining Live GCP Acceptance Prerequisite

Live Cloud Build trigger verification (`gcloud builds triggers describe`) and an actual submitted build in `curious-subject-477114-e4` (`europe-west1`) are `BLOCKED` pending authenticated operator access and explicit human approval of the Phase 4.5 disposable test operation.
