# Phase 4.3 — PIAM and Shell Script Governance Acceptance

**Project:** Curriculum Server (`beresdowds-afk/CurriculumServer-`)  
**Target GCP Project:** `curious-subject-477114-e4` (`797788066041`, `europe-west1`)  
**Governance Authorities:**
- **Inventory & Hash Baseline:** `scripts/governance/shell-script-governance.sh` + `scripts/governance/reviewed-script-baseline.json` (`isExecutionAllowList: false`)
- **Eligibility & Controlled Submission:** `server/csiime/shellScriptGovernanceService.ts`
- **Independent Authorization Authority:** `server/piamVerificationAdapter.ts` + `server/csiime/piamGovernanceBridge.ts`

---

## 1. Complete Static Shell Script Inventory (All 18 Repository `.sh` Files)

All 18 `.sh` scripts discovered across the entire repository were inspected statically (zero scripts executed to inspect behavior) and independently verified with `sha256sum` against `scripts/governance/reviewed-script-baseline.json`. **Unclassified scripts: 0. Drifted scripts: 0. Missing baseline scripts: 0.**

| # | Exact Path | Verified SHA-256 Digest | Purpose | Risk | Read-Only / Mutating | Target Resources | Required Identity / Permissions | Approval Requirement | Execution Eligibility & Notes |
| :-: | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | `deploy/deploy-billing-payments.sh` | `f33bf8a646a52479ae00cf4a8f8b9bf39f947dfb6f9afc08b199c4b2354bb55d` | Deploys isolated billing-payments & payment-provider-provisioner Cloud Run services + Secret Manager/IAM bindings | `HIGH` | Mutating | Cloud Run services, Secret Manager, IAM | `curriculum-ci-deployer` | `YES_HUMAN_AND_CSIIME` | `MANUAL_CLOUD_BUILD_APPROVAL_REQUIRED` (`REMEDIATION_REQUIRED`: remove `:latest` secret refs; keep `BILLING_PAYMENTS_ENABLED=false`) |
| 2 | `deploy/deploy-central-curriculum-textbook-databases.sh` | `d8f9741df738b59afaedf2825791e918beebbf1ae556efb798bf37362026b40f` | Legacy central curriculum textbook DB wrapper (mutating flags retired in Stage 1 PG17 alignment) | `CRITICAL` | Mutating (retired) / Verify | PostgreSQL databases & schemas | `curriculum-migration-worker` | `YES_HUMAN_AND_CSIIME` | **BLOCKED** (`BLOCKED_UNTIL_OVERLAP_RESOLVED` — `OVERLAP_CONFLICT_WITH_PROVISION_POSTGRESQL`; `MANUAL_REVIEW_ONLY`) |
| 3 | `deploy/provision-curriculum-gcp-foundation.sh` | `c951e30e2f07fd039afc084c2eb3a89eee0eb2552246ec62a6595e2d8d22c61a` | Reconciles GCP project foundation, APIs, WIF, Artifact Registry, logistics Pub/Sub topics, Cloud Tasks queue, and Secret Manager containers | `CRITICAL` | Mutating (`--dry-run` preview supported) | GCP APIs, WIF, Artifact Registry, Pub/Sub, Cloud Tasks, Secret Manager, IAM | `curriculum-infra-provisioner` | `YES_HUMAN_AND_CSIIME` | `MANUAL_CLOUD_BUILD_APPROVAL_REQUIRED` (`REMEDIATION_RECOMMENDED`; adopt-before-create required) |
| 4 | `deploy/provision-postgresql-databases.sh` | `947c2708d8e06f811b9d6020924260a260e6c1441bff228b7bfa1cdcf2bdf597` | Canonical platform PostgreSQL 17 DB/schema/role/migration script (`supabase-postgres` default, `direct-postgres`, `gcp-cloudsql`) | `CRITICAL` | Mutating (defaults to `--dry-run`) | Supabase PostgreSQL / Cloud SQL PostgreSQL, schemas, roles | `curriculum-migration-worker` | `YES_HUMAN_AND_CSIIME` | `MANUAL_CLOUD_BUILD_APPROVAL_REQUIRED` (`REMEDIATION_REQUIRED` — `OVERLAP_AND_NAMING_CONFLICT` between `curriculum-postgres-prod` and `curriculum-postgres-primary`) |
| 5 | `scripts/governance/shell-script-governance.sh` | `f86e2da2675d3f9c1b148f505948324bbf488992a4ec918d01764d0711e15af3` | Read-only repository shell-script inventory, classification, SHA-256 hash & baseline drift checker | `LOW` | Read-only | Local repository filesystem only | `cloudbuild-governance-sa` | `NO` | `CLOUD_BUILD_READ_ONLY_AUDIT` (`COMPLIANT`) |
| 6 | `scripts/provision-central-storage.sh` | `0cef4adc2e8f20aae7420b9f3b9a40e698eccc8584b3ac7b3faaff24277c181b` | Creates/configures central GCS bucket with UBLA, PAP, versioning | `HIGH` | Mutating (no `--dry-run` yet) | GCS bucket, IAM | `curriculum-infra-provisioner` | `YES_HUMAN_AND_CSIIME` | `MANUAL_CLOUD_BUILD_APPROVAL_REQUIRED` (`REMEDIATION_REQUIRED`: CFIPRE required; `--dry-run` blocked until implemented) |
| 7 | `scripts/provision-cf-hr.sh` | `17d6af6b77916614fcf775d4f4eb75531488ab9c8c40a34d9c5aa39cc9d1dc20` | Provisions Curriculum Flow HR schema migrations (`038–043`) and optional acceptance checks | `HIGH` | Mutating (`--dry-run` & `--tests-only` supported) | PostgreSQL schemas (`038–043`) | `curriculum-migration-worker` | `YES_FOR_APPLY_NO_FOR_DRY_RUN` | `CONTROLLED_DRY_RUN_OR_APPROVED_APPLY` (`COMPLIANT_WITH_SAFEGUARDS`; CFIPRE + separate migration credentials required) |
| 8 | `scripts/provision-sirat-auth.sh` | `c80c2e53ee19dccad2fb409d684574ff05bdc1d1dc5141e53729eac71879319a` | Provisions School Instance Auth (SIRAT) migrations (`033–037`) and auth acceptance tests | `HIGH` | Mutating (`--dry-run` & `--tests-only` supported) | PostgreSQL schemas (`033–037`) | `curriculum-migration-worker` | `YES_FOR_APPLY_NO_FOR_DRY_RUN` | `CONTROLLED_DRY_RUN_OR_APPROVED_APPLY` (`COMPLIANT_WITH_SAFEGUARDS`; CFIPRE + separate migration credentials required) |
| 9 | `scripts/provision-tenant-db.sh` | `be58a681e8d0ac824c102c1aac904849b7aca59cee364b46542deca0c72efa33` | Prepares/verifies tenant DB and invokes `scripts/run-migrations.sh` unless `--dry-run` is passed | `HIGH` | Mutating unless `--dry-run` | Tenant PostgreSQL database & migrations | `curriculum-migration-worker` | `YES_FOR_APPLY_NO_FOR_DRY_RUN` | `DRY_RUN_ONLY_AUTOMATIC_APPLY_REQUIRES_APPROVAL` (`REMEDIATION_REQUIRED`; CFIPRE + migration approval required outside `--dry-run`) |
| 10 | `scripts/run-migrations.sh` | `d9201e7fe0f6d519a2700338dc98e0cadad20b3f44acea4be524b43e2a96d199` | Central migration runner invoking `server/db/migrateCli.ts` with non-pooled `MIGRATION_DATABASE_URL` | `HIGH` | Mutating (`--dry-run` supported) | Central/tenant PostgreSQL migrations | `curriculum-migration-worker` | `YES_HUMAN_AND_CSIIME` | `MANUAL_CLOUD_BUILD_APPROVAL_REQUIRED` (`COMPLIANT_WITH_SAFEGUARDS`; rejects Supavisor port 6543) |
| 11 | `scripts/textbook-db/textbook-db-migrate.sh` | `5c861cbf66eb5dd8ccfa35824f9a5191c15a0c7a14c8245644350edc7a5935d7` | Wraps `server/textbooks/governanceCli.ts migrate` | `HIGH` | Mutating | `central_textbooks` PostgreSQL schema | `curriculum-migration-worker` | `YES_HUMAN_AND_CSIIME` | `MANUAL_CLOUD_BUILD_APPROVAL_REQUIRED` (`REMEDIATION_REQUIRED`: remove runtime `DATABASE_URL` fallback) |
| 12 | `scripts/textbook-db/textbook-db-provision.sh` | `aba0eb15cb5e32aa8ab624969b183f59003a99a1fa1f48dd1eeceaa18bb2fb51` | Wraps `server/textbooks/governanceCli.ts provision` | `HIGH` | Mutating | `central_textbooks` PostgreSQL schema | `curriculum-migration-worker` | `YES_HUMAN_AND_CSIIME` | `MANUAL_CLOUD_BUILD_APPROVAL_REQUIRED` (`REMEDIATION_REQUIRED`: CFIPRE required; remove runtime `DATABASE_URL` fallback) |
| 13 | `scripts/textbook-db/textbook-db-verify.sh` | `43dee8582c6840f8b7f72ac78be72762cbc00eedd762262f740cd0562ce9ff95` | Read-only SELECT verification of `central_textbooks` tables, triggers & policies | `LOW` | Read-only | `central_textbooks` PostgreSQL schema | `cloudbuild-verification-sa` | `NO` | `CLOUD_BUILD_READ_ONLY_AUDIT` (`REMEDIATION_RECOMMENDED`: bind dedicated read-only DB role) |
| 14 | `scripts/textbook-db/textbook-policy-seed.sh` | `8438b00cf6b6d552076129d403bb75613f0c5229bc69507a0ce770779d2f09a5` | Idempotent upsert of `central_textbooks.textbook_generation_policies` | `HIGH` | Mutating | `central_textbooks` policy rows | `curriculum-migration-worker` | `YES_HUMAN_AND_CSIIME` | `MANUAL_CLOUD_BUILD_APPROVAL_REQUIRED` (`REMEDIATION_REQUIRED`: enforce `MIGRATION_DATABASE_URL != DATABASE_URL`) |
| 15 | `scripts/textbook-db/textbook-system-install.sh` | `8ca85993d6a1b7fa3aa681b88136412406dd42ddb1f133e2c902796c3607e7b5` | Composite batch wrapper chaining provision -> migrate -> seed -> verify without approval breaks | `CRITICAL` | Mutating (composite batch) | `central_textbooks` full lifecycle | `curriculum-migration-worker` | `YES_HUMAN_AND_CSIIME` | **PROHIBITED** (`PROHIBITED_BATCH_MANUAL_APPROVAL_ONLY`; `MANUAL_REVIEW_ONLY`; execute single-script stages only) |
| 16 | `scripts/verify-cloud-run-jobs.sh` | `8d376c856ba58f83c9a7b1b99f870d70952b7327d167ba839fabb46a5d611a2f` | Read-only `gcloud run jobs describe` verification | `LOW` | Read-only | Cloud Run Jobs metadata | `cloudbuild-verification-sa` | `NO` | `CLOUD_BUILD_READ_ONLY_AUDIT` (`COMPLIANT`) |
| 17 | `scripts/verify-csiime-governed-readiness.sh` | `989c6b064e474b101977833b429cf5ebf22eefa5449f4327d91627c7447b8f1e` | Read-only CS-IIME readiness inspector (`--mode=production\|local-dev`) | `LOW` | Read-only | CS-IIME readiness telemetry | `cloudbuild-verification-sa` | `NO` | `CLOUD_BUILD_READ_ONLY_AUDIT` (`COMPLIANT`) |
| 18 | `scripts/verify-gcp-domain-separation.sh` | `eb27ab564bbc5d02de829cad9ac82ca4d4558cf68785ba9ecebbe3af6dccd8e3` | Read-only Cloud Run / domain-mapping / trigger inspection and HTTPS GET probes | `LOW` | Read-only | Cloud Run services, domain mappings, triggers | `cloudbuild-verification-sa` | `NO` | `CLOUD_BUILD_READ_ONLY_AUDIT` (`COMPLIANT`) |

---

## 2. Positive & Negative Governance Test Matrix (13 Mandatory Cases)

Executed in `server/verification/stage4OperationalAcceptance.test.ts` (`Stage 4.3`), `server/csiime/shellScriptGovernance.test.ts`, `server/csiime/gcpInfrastructureExecution.test.ts`, and `scripts/piam-governance/*.test.mjs`:

| # | Test Scenario (Section 9) | Result | Enforcement Evidence |
| :-: | :--- | :--- | :--- |
| 1 | Valid script & matching SHA-256 hash | **PASS** | `scripts/verify-csiime-governed-readiness.sh` passes eligibility with exact baseline SHA-256 match. |
| 2 | Modified script (content drift) | **PASS** | Tampered copy in isolated workspace rejected fail-closed with `SCRIPT_CONTENT_DRIFT_DETECTED` (`REQUIRES_REVALIDATION`). |
| 3 | Unknown script | **PASS** | `scripts/nonexistent-arbitrary-script.sh` rejected with `SCRIPT_NOT_FOUND`; unclassified script rejected with `SCRIPT_UNCLASSIFIED_BLOCKED`. |
| 4 | Missing approval | **PASS** | Mutating `scripts/provision-cf-hr.sh` apply without `approvalRef` rejected with `APPROVAL_ENFORCEMENT_FAILED`. |
| 5 | Invalid approval | **PASS** | Unregistered `APPROVAL-DOES-NOT-EXIST` rejected by `ShellScriptGovernanceService` and PIAM adapter. |
| 6 | Expired approval | **PASS** | Past `expiresAt` (`APR-EXPIRED-001`) rejected fail-closed. |
| 7 | Revoked approval | **PASS** | `revokeReviewedApproval('APR-REVOKED-001')` causes immediate rejection. |
| 8 | Approval for another script | **PASS** | `APR-OTHER-SCRIPT` bound to `verify-csiime-governed-readiness.sh` rejected when presented for `provision-cf-hr.sh`. |
| 9 | Approval for another resource | **PASS** | `piam-other-res` bound to `other-resource` rejected when presented for `stage4-test-resource`. |
| 10 | Unauthorised principal / execution identity | **PASS** | `backend-runtime` rejected with `UNAUTHORIZED_EXECUTION_IDENTITY`; suspended principal rejected (`principalVerified: false`). |
| 11 | Excessive permissions | **PASS** | `roles/owner` rejected by `CsIimePiamGovernanceAdapter` and `CsIimeExecutionPlanner` (`FORBIDDEN_BROAD_IAM_ROLE`). |
| 12 | Destructive operation without required approval | **PASS** | Destructive operations without valid PIAM approval or declared `recoveryStrategy` fail closed (`REJECTED` / `APPROVAL_REQUIRED`). |
| 13 | Duplicate execution request | **PASS** | Replayed `idempotencyKey` rejected with HTTP 409 `DUPLICATE_EXECUTION_REQUEST`; replayed PIAM approval rejected on single-use consumption. |

---

## 3. PIAM Independence Verification

- **No Self-Manufactured Approvals:** `CsIimePiamGovernanceAdapter` defaults to `UnavailablePiamVerificationAdapter` (`status: 'PIAM_UNAVAILABLE'`, `authorized: false`) whenever live PIAM HTTP verification credentials (`CSIIME_PIAM_VERIFY_ENDPOINT`, `CSIIME_PIAM_API_TOKEN`, `CSIIME_PIAM_SIGNING_SECRET`) are absent.
- **Authoritative Revocation Overrides Local State:** Verified in `Stage 4.3` that when the authoritative PIAM verifier returns `REVOKED` (`piam-auth-revoked-live`), `CsIimePiamGovernanceAdapter.evaluateAuthorization()` returns `authorized: false` (`DENIED`) regardless of any local record.
- **Live External PIAM Connectivity:** `BLOCKED` in AI Studio sandbox (external PIAM endpoint URL and credentials are not injected in this environment).


---

## 4. Stage 4.3 Remediation & Hardening Addendum

### 4.1 Real Method Verification (Part F4)
Verified the four authoritative `ShellScriptGovernanceService` (`server/csiime/shellScriptGovernanceService.ts`) methods directly in source and tests:
1. `inspectInventory()` — scans repository `.sh` files, compares live SHA-256 against `scripts/governance/reviewed-script-baseline.json`, confirms `18/18` classified, `0` unclassified, `0` drifted, and enforces `isExecutionAllowList: false`.
2. `registerReviewedApproval(input)` — validates `approvalRef`, 64-char SHA-256, `approvedBy`, ISO-8601 `expiresAt`, and blocks approval registration for unclassified, overlap-blocked, or prohibited composite batch scripts.
3. `evaluateExecutionEligibility(request, principal)` — enforces single-script path hygiene, workspace confinement, baseline & live SHA-256 integrity, commit SHA binding, overlap/batch bans, environment scope, canonical least-privilege execution identity, database provider & separate migration credential rules, adopt-before-create attestation, CFIPRE readiness attestation, and full reviewed approval binding (**hardened in Stage 4.3** to enforce `approvedTargetScope === request.targetResourceScope`, requester/approver separation of duties `approvedBy !== requestedBy`, AI/automated self-approval rejection, and `CONSUMED` single-use state checking).
4. `submitControlledCloudBuildExecution(request, principal)` — calls `evaluateExecutionEligibility()` fail-closed prior to dispatch, binds all canonical substitutions to `deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml`, **marks mutating (`apply`/`migrate`/`seed`) approvals `CONSUMED` upon accepted submission** to block approval replay, and persists Section 12 audit evidence to the tamper-evident ledger.

### 4.2 Cloud Build Execution Contract & Substitution Allowlist Hardening (Part F5)
- Hardened `GoogleCloudBuildSubmissionAdapter.validateSubmissionPreconditions()` (`server/csiime/cloudBuildSubmissionAdapter.ts`) with `ALLOWED_GOVERNED_SUBSTITUTION_KEYS` and `UNEXPECTED_BUILD_SUBSTITUTION`:
  - Rejects any caller-supplied substitution key outside the strict 21-key canonical allowlist (e.g., `_EXECUTE_DEPLOY`, `_ARBITRARY_INJECTED`, `_SCME_COMMISSIONING_APPROVED`).
  - Rejects shell metacharacters (`[;&|`$<>\n\r]`) in any substitution value.
  - Rejects any caller substitution attempting to override protected governance fields (`_PROJECT_ID`, `_REGION`, `_EXECUTION_ID`, `_CSIIME_DECISION_ID`, `_PIAM_AUTHORIZATION_ID`, `_APPROVAL_REF`, `_EXECUTE_LIVE`, `_SCRIPT_PATH`, `_SCRIPT_SHA256`, `_EXECUTION_IDENTITY`, etc.) with a conflicting value.

### 4.3 Part F6 Adversarial & Negative Test Matrix (17/17 Verified Fail-Closed)
All 17 mandatory adversarial cases are verified in `server/verification/stage41To43Remediation.test.ts` (`5/5 PASS`) alongside `server/verification/stage4OperationalAcceptance.test.ts` (`5/5 PASS`) and `server/csiime/shellScriptGovernance.test.ts`:

| # | Adversarial Case | Enforcing Boundary | Verified Outcome |
| :-: | :--- | :--- | :--- |
| 1 | Approval missing | `ShellScriptGovernanceService` / `CsIimePiamGovernanceAdapter` | **PASS (Blocked)** — `APPROVAL_ENFORCEMENT_FAILED` / `APPROVAL_REQUIRED`, 0 dispatches |
| 2 | Approval expired | `ShellScriptGovernanceService` / `GoogleCloudBuildSubmissionAdapter` | **PASS (Blocked)** — `approval expired at ...` / `EXPIRED_PIAM_AUTHORIZATION` |
| 3 | Approval revoked | `ShellScriptGovernanceService` / `CsIimePiamGovernanceAdapter` | **PASS (Blocked)** — `REVOKED` rejected immediately |
| 4 | Approval scope mismatch | `ShellScriptGovernanceService` (Stage 4.3 hardening) | **PASS (Blocked)** — `targetResourceScope` != `approvedTargetScope` rejected |
| 5 | Wrong approving principal | `ShellScriptGovernanceService` (Stage 4.3 hardening) | **PASS (Blocked)** — self-approval (`approvedBy === requestedBy`) and AI actor (`gemini-*`) rejected |
| 6 | Script hash mismatch | `ShellScriptGovernanceService` / `GoogleCloudBuildSubmissionAdapter` | **PASS (Blocked)** — `does not match live script SHA-256` / `INVALID_SCRIPT_HASH` |
| 7 | Script path substitution | `ShellScriptGovernanceService` | **PASS (Blocked)** — `../../etc/passwd.sh`, `scripts/*.sh`, metacharacters rejected |
| 8 | Modified execution plan | `CsIimePiamGovernanceAdapter` | **PASS (Blocked)** — `PLAN_MODIFIED` invalidates prior approval |
| 9 | Changed target project | `GoogleCloudBuildSubmissionAdapter` / `CsIimeExecutionPlanner` | **PASS (Blocked)** — `INVALID_TARGET_PROJECT` / `PROJECT_NOT_AUTHORIZED` |
| 10 | Unauthorized service identity | `ShellScriptGovernanceService` / `GoogleCloudBuildSubmissionAdapter` | **PASS (Blocked)** — `backend-runtime`, `vertex-express`, `@cloudbuild.gserviceaccount.com` rejected |
| 11 | Duplicate execution request | `GcpInfrastructureExecutionService` | **PASS (Blocked)** — HTTP 409 `DUPLICATE_EXECUTION_REQUEST` |
| 12 | Replay of an old approval | `ShellScriptGovernanceService` (Stage 4.3 hardening) / `PiamVerificationAdapter` | **PASS (Blocked)** — mutating approval transitions to `CONSUMED`; second submission throws |
| 13 | Unexpected Cloud Build substitutions | `GoogleCloudBuildSubmissionAdapter` (Stage 4.3 hardening) | **PASS (Blocked)** — `UNEXPECTED_BUILD_SUBSTITUTION` on extra keys, metacharacters, or protected overrides |
| 14 | Attempted public-ingress modification | `CsIimeExecutionPlanner` (Stage 4.2 hardening) | **PASS (Blocked)** — `FORBIDDEN_INTERNAL_INGRESS_WEAKENING` on `unified-backend` & `curriculum-scme` |
| 15 | Execution without explicit live authorization | `GoogleCloudBuildSubmissionAdapter` | **PASS (Blocked)** — `SIMULATION_MODE_SUBMISSION_BLOCKED` and `VALIDATION` mutating `UNSUPPORTED_OPERATION` |
| 16 | Discovery failure misrepresented as absence | `CsIimeDiscoveryService` + `evaluateAdoptBeforeCreatePlan` | **PASS (Blocked)** — `403` -> `INSPECTION_DENIED` -> `BLOCKED` (never `MISSING` / `CREATE_NEW`) |
| 17 | Approval failure followed by execution attempt | `ShellScriptGovernanceService.submitControlledCloudBuildExecution` | **PASS (Blocked)** — throws `ShellScriptGovernanceError` with `submittedRequests.length === 0` |
