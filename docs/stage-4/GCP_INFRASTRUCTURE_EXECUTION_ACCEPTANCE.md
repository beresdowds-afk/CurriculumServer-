# Phase 4.5 — Real GCP Infrastructure Execution Acceptance

**Project:** Curriculum Server (`beresdowds-afk/CurriculumServer-`)  
**Target GCP Project:** `curious-subject-477114-e4` (`797788066041`, `europe-west1`)  
**Central Stage 4 Milestone Status:** **`BLOCKED` (Environment & Approval Prerequisite)**

---

## 1. Honest Execution Status Boundary

Per Sections 5, 11, 20, and 22:
- **Mocked Repository Lifecycle:** **PASS** in `server/verification/stage4OperationalAcceptance.test.ts` and `server/csiime/gcpInfrastructureExecution.test.ts` (all 11 lifecycle steps plus adoption, idempotency, failure, permission denial, invalid target, partial failure, approval revocation, and recovery verified against deterministic HTTP test doubles).
- **Live GCP Infrastructure Execution:** **`BLOCKED`**. The AI Studio execution container has no `gcloud` CLI, no GCP credentials (ADC/OIDC/Workload Identity), no live external PIAM endpoint, and no explicit live-mutation approval for project `curious-subject-477114-e4`.
- **Zero Fabricated Evidence:** No GCP build IDs, live Cloud Run revision names, live execution timestamps, or live PIAM approval references have been fabricated.

---

## 2. Proposed Disposable Non-Production Live Test Specification (Section 20 Mandatory Pre-Mutation Contract)

Before any operator executes the central Stage 4 real-GCP milestone, the following Section 20 pre-mutation specification must be reviewed and explicitly approved (and confirmed non-colliding via live read-only inspection first):

| Section 20 Requirement | Exact Specification |
| :--- | :--- |
| **Track Classification** | **Stage 4 Track 1 — Initial Cloud Build & Governed Infrastructure Acceptance** (independent of Track 2 standalone customer-project provisioning components). |
| **Canonical Developer Connect Source** | `projects/curious-subject-477114-e4/locations/europe-west1/connections/curriculumserver-github/gitRepositoryLinks/curriculumserver-repo` (`beresdowds-afk/CurriculumServer-`). |
| **Exact Target Resource** | Disposable non-production Cloud Storage bucket `gs://curriculum-stage4-acceptance-verify-797788066041` in project `curious-subject-477114-e4` (Project Number `797788066041`), region `europe-west1` (isolated from all production buckets, databases, IAM policies, DNS zones, and customer projects). |
| **Exact Proposed Change** | Create empty bucket with `uniformBucketLevelAccess=true`, `publicAccessPrevention=enforced`, `versioning=enabled`, labels `managed-by=cs-iime,stage=stage4-acceptance,disposable=true`; independently verify all 6 required properties via Storage v1 GET; reconcile desired vs. actual state; then execute a **separately PIAM-approved** reversible deletion rollback and independently verify `404 NOT_FOUND` absence before marking `ROLLED_BACK`. |
| **Identity Performing the Change** | `curriculum-infra-provisioner@curious-subject-477114-e4.iam.gserviceaccount.com` (invoked exclusively via Cloud Build controlled execution trigger in `europe-west1`; never `vertex-express`, never runtime SAs, never default Cloud Build SA). |
| **Required Permissions** | `storage.buckets.create`, `storage.buckets.get`, `storage.buckets.update`, `storage.buckets.delete` (strictly scoped to the disposable acceptance bucket or non-production acceptance scope; zero `roles/owner` or `roles/editor`). |
| **Expected Result (6-Point Independent Verification)** | Cloud Build succeeds -> CS-IIME marks `EXECUTED` -> CS-IIME independently reads bucket metadata via `https://storage.googleapis.com/storage/v1/b/curriculum-stage4-acceptance-verify-797788066041` -> confirms all 6 invariants: (1) `projectNumber === "797788066041"`, (2) `location === "EUROPE-WEST1"`, (3) `uniformBucketLevelAccess.enabled === true`, (4) `publicAccessPrevention === "enforced"`, (5) `versioning.enabled === true`, and (6) required acceptance labels match -> transitions `VERIFIED -> COMPLETED` -> tamper-evident ledger records build ID, decision ID, PIAM approval ref, and SHA-256 verification evidence. Any mismatch fails closed (`STATE_DRIFT_DETECTED` / `ROLLBACK_REQUIRED`). |
| **Rollback / Recovery Plan** | Because the bucket is empty and disposable, issue a **separate** independent PIAM-approved rollback operation (`gcp.storage.bucket.manage:delete`) via Cloud Build (`executeAuthorizedRollback` accepts `COMPLETED` state), then require independent Storage v1 GET `404 NOT_FOUND` absence verification (fails closed with `ROLLBACK_VERIFICATION_FAILED` if bucket still exists or API is unreachable) before recording `absenceVerification` ledger evidence and transitioning to `ROLLED_BACK`. |
| **Approval Requirement** | (1) Independent PIAM human approval bound to the canonical `planIntegrityHash` and exact target bucket name (`requester !== approver`, MFA verified, short-lived TTL), (2) Native Google Cloud Build manual trigger approval (`approvalConfig.approvalRequired: true`), and (3) A separate PIAM human approval bound to the rollback operation before deletion. |

> **Explicit Non-Experiment Guardrail (Section 11):** Production database migrations, destructive IAM changes, live domain modifications, and customer GCP project creation are strictly excluded from initial Stage 4 acceptance experiments.

---

## 3. 11-Step Required Lifecycle Verification Matrix

| Step | Lifecycle Stage (Section 11) | Mocked Acceptance (`stage4OperationalAcceptance.test.ts`) | Live GCP Execution (`curious-subject-477114-e4`) |
| :-: | :--- | :--- | :--- |
| 1 | CS-IIME discovers target resource | **PASS (Mocked)** | `BLOCKED` (awaiting operator GCP auth) |
| 2 | CS-IIME produces proposed operation & canonical `planIntegrityHash` | **PASS (Mocked)** | `BLOCKED` |
| 3 | Operation reviewed (`PLANNED -> VALIDATED`) | **PASS (Mocked)** | `BLOCKED` |
| 4 | PIAM independently authorises operation | **PASS (Mocked)** | `BLOCKED` (awaiting live PIAM endpoint & human approver) |
| 5 | Shell Script Governance validates execution artefact / immutable plan spec | **PASS (Mocked)** | `BLOCKED` |
| 6 | CS-IIME submits controlled operation to Cloud Build | **PASS (Mocked)** | `BLOCKED` |
| 7 | Cloud Build executes operation | **PASS (Mocked)** | `BLOCKED` |
| 8 | GCP reflects resulting resource state | **PASS (Mocked)** | `BLOCKED` |
| 9 | CS-IIME independently reads & verifies resulting GCP state | **PASS (Mocked)** | `BLOCKED` |
| 10 | CS-IIME records tamper-evident execution result in ledger | **PASS (Mocked)** | `BLOCKED` |
| 11 | Reconciliation confirms intended and actual states match (`VERIFIED -> COMPLETED`) | **PASS (Mocked)** | `BLOCKED` |

---

## 4. Additional Phase 4.5 Test Scenarios

| Additional Test (Section 11) | Mocked Repository Test Coverage | Result (Mocked) | Live GCP Status |
| :--- | :--- | :--- | :--- |
| Existing-resource adoption | `Stage 4.2` (`legacy-unadopted-svc` -> `OWNERSHIP_UNCERTAIN`), `gcpInfrastructureExecution.test.ts` | **PASS** | `BLOCKED` |
| Idempotent repeat request | `Stage 4.5 / 4.7 / 4.8` (`DUPLICATE_EXECUTION_REQUEST` on repeated `idempotencyKey`) | **PASS** | `BLOCKED` |
| Failed execution | `Stage 4.5 / 4.7 / 4.8` (Cloud Build `FAILURE` -> `ROLLBACK_REQUIRED`) | **PASS** | `BLOCKED` |
| Permission denial | `gcpInfrastructureExecution.test.ts` (`MISSING_IAM_PERMISSIONS` -> `BLOCKED`) | **PASS** | `BLOCKED` |
| Invalid target | `Stage 4.2` & `Stage 4.4` (`INVALID_TARGET_PROJECT` / invalid resource rejected) | **PASS** | `BLOCKED` |
| Partial failure | `gcpInfrastructureExecution.test.ts` (`PARTIALLY_APPLIED` -> `ROLLBACK_REQUIRED`) | **PASS** | `BLOCKED` |
| Approval revocation | `Stage 4.3` & `Stage 4.8` (revoked PIAM approval -> `REJECTED`, 0 Cloud Build calls) | **PASS** | `BLOCKED` |
| Recovery after interruption | `server/csiime/csiimePriority1Execution.test.ts` (`resumeProvisioning` checkpoint recovery) | **PASS** | `BLOCKED` |

---

## 5. Operator Runbook to Complete Live Phase 4.5 Acceptance

1. Authenticate in an authorized GCP operator shell against `curious-subject-477114-e4` (`europe-west1`) and confirm billing is active (`gcloud billing projects describe curious-subject-477114-e4`).
2. Run read-only pre-inspection (`gcloud storage buckets describe gs://curriculum-stage4-acceptance-verify-797788066041` — must confirm absent before creation).
3. Obtain independent PIAM approval bound to the canonical `planIntegrityHash` for `gcp.storage.bucket.manage:create`.
4. Submit through CS-IIME (`POST /api/v1/csiime/gcp-execution/operations`) and approve the native Cloud Build manual trigger in `europe-west1`.
5. Capture real Cloud Build ID, build log URL, CS-IIME decision ID, PIAM approval ref, independent GET readback response, reconciliation status (`VERIFIED -> COMPLETED`), and subsequent PIAM-approved rollback (`ROLLED_BACK`) evidence into this document.
