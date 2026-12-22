# Phase 4.7 — Security, Failure Recovery and Reconciliation Acceptance

**Project:** Curriculum Server (`beresdowds-afk/CurriculumServer-`)  
**Target GCP Project:** `curious-subject-477114-e4` (`797788066041`, `europe-west1`)

---

## 1. Identity and Access Security Review

| Security Boundary (Section 13) | Repository Enforcement | Mocked Test Result | Live GCP IAM Audit Status |
| :--- | :--- | :--- | :--- |
| **Cloud Build identity separation** | `validation.cloudbuild.yaml` uses `scme-build-validator` (zero deploy/secret perms); deployment & privileged pipelines use `curriculum-ci-deployer` / `curriculum-infra-provisioner` / `curriculum-migration-worker`; rejects default Compute SA, default Cloud Build SA, and `vertex-express`. | **PASS** | `BLOCKED` (no live GCP IAM access) |
| **Runtime identity separation** | `curriculum-server` -> `cs-frontend-runtime`; `curriculum-flow` -> `cf-frontend-runtime`; `unified-backend` -> `backend-runtime`; `curriculum-scme` -> `scme-runtime`; `curriculum-provisioning-agent` -> `provisioning-agent-runtime`. Verified across manifests and `cloudbuild.yaml`. | **PASS** | `BLOCKED` |
| **Least-privilege IAM** | `validateIamSpecificationRegistry()` and `CsIimeExecutionPlanner` forbid `roles/owner`, `roles/editor`, and wildcard broad roles. | **PASS** | `BLOCKED` |
| **Service-account impersonation restrictions** | Restricted to explicit narrow `iam.serviceAccounts.actAs` bindings; zero unrestricted impersonation. | **PASS** | `BLOCKED` |
| **Cloud Build execution permissions** | `GoogleCloudBuildSubmissionAdapter` enforces `APPROVED_CLOUD_BUILD_CONFIGS` and approved build SAs only. | **PASS** | `BLOCKED` |
| **PIAM independence** | Fail-closed `UnavailablePiamVerificationAdapter` default; external revocation overrides local state; requester != approver enforced. | **PASS** | `BLOCKED` |
| **CS-IIME governance enforcement** | Direct Cloud Build bypass (`bypassCloudBuild: true`) and AI self-approval (`assertNotAiSelfApproval`) fail closed. | **PASS** | `BLOCKED` |
| **SCME secret-access boundaries** | CS-IIME Secret Manager adapters are strictly metadata-only (`requestedSecretPayloadAccess: true` rejected); central audit-signing KMS key excluded from SCME (`assertScmeNoAuditSigningPrivateKeyAccess`). | **PASS** | `BLOCKED` |

---

## 2. Secrets & SCME Production Restrictions

### 2.1 Secret Handling Invariants
- SCME (`curriculum-scme`) remains the sole authoritative secrets-management and cryptographic key-access engine for Curriculum Server.
- No customer school instance or ordinary frontend/platform workload receives direct access to central secrets databases, master vault keys, or another school's secrets.
- `redactSensitiveOutput()` (`server/cfipre/scriptExecutionRegistry.ts`) and `sanitizeAuditDetails()` (`server/csiime/ledgerRepository.ts`) strip connection-string passwords, `CONTROL_PLANE_SECRET`, bearer tokens, and private keys before emitting errors, logs, or ledger records (verified in `Stage 4.5 / 4.7 / 4.8`).

### 2.2 SCME Production Prerequisites & Commissioning Gate (`server/scme/scmeCommissioningGate.ts`)
- **`curriculum-control-plane-secret` Status Note (Section 13):** A prior operational correction reported `curriculum-control-plane-secret` installed in GCP Secret Manager. This assessment does **not** report the secret itself as absent; however, live Secret Manager metadata inspection, `scme-runtime` IAM `secretAccessor` binding, and live `CONTROL_PLANE_SECRET` consumption at boot remain **unverified** in the AI Studio sandbox (`BLOCKED`).
- **Fail-Closed Commissioning Gate Verified:** `evaluateScmeCommissioningGate()` returns `NOT_COMMISSIONED_BLOCKED` (`passed: false`) by default across all 15 gates, preventing premature SCME deployment.
- **Remaining Unverified Live SCME Prerequisites:**
  1. Live `CONTROL_PLANE_SECRET` consumption and `/readyz` verification on `curriculum-scme`.
  2. Live backend-to-SCME authenticated Google OIDC invocation (`backend-runtime` -> `roles/run.invoker` + `SCME_SERVICE_AUDIENCE`).
  3. Live Google Secret Manager production bindings (`curriculum-scme-postgres-runtime-url`, `curriculum-scme-storage-vault-keys`, `curriculum-scme-storage-vault-active-key-id`, `curriculum-control-plane-secret`).
  4. Live Cloud KMS master key (`curriculum-scme-master-key`) and `scme-runtime` encrypter/decrypter IAM binding.
  5. **Architectural Alignment Confirmation Required:** Resolve the documented discrepancy between Stage 4 Section 17 (*"Curriculum Server SCME database arrangement: Supabase unless separately approved"*) and `deploy/cloud-run/curriculum-scme-service.yaml` / `scmeCommissioningGate.ts` (which currently mandate dedicated Cloud SQL `curriculum_scme` with zero Supabase fallback). Do **not** deploy `curriculum-scme` until explicitly reconciled and all 15 gates pass.

---

## 3. Failure Recovery Test Matrix (All 11 Mandatory Cases)

| # | Failure Mode (Section 13) | Repository Test Evidence | Result (Mocked) | Safe Recovery Behavior Verified |
| :-: | :--- | :--- | :--- | :--- |
| 1 | Build failure | `Stage 4.5 / 4.7 / 4.8` (`buildStatus: 'FAILURE'`) | **PASS** | Transitions to `FAILED -> ROLLBACK_REQUIRED`; emits `CLOUD_BUILD_FAILURE` & reconciliation guidance. |
| 2 | GCP API failure | `gcpInfrastructureExecution.test.ts` (502/503 & 404 transport failures) | **PASS** | Fails closed with classified `GCP_API_TRANSIENT`/`GCP_API_PERMANENT` error; never fabricates success. |
| 3 | Permission denial | `gcpInfrastructureExecution.test.ts` (`MISSING_IAM_PERMISSIONS`) | **PASS** | Transitions to `BLOCKED` before Cloud Build submission; emits least-privilege JIT proposal without auto-escalating. |
| 4 | Approval revocation | `Stage 4.3` & `Stage 4.8` (`piam-revoked-neg-e2e`) | **PASS** | Immediate `REJECTED`; 0 Cloud Build calls; rejection logged to tamper-evident ledger. |
| 5 | Script modification | `Stage 4.3` (`SCRIPT_CONTENT_DRIFT_DETECTED`) | **PASS** | Blocked with `REQUIRES_REVALIDATION`; refuses execution until re-reviewed and re-pinned. |
| 6 | Job / build timeout | `gcpInfrastructureExecutionService.ts` (`nativeStatus: 'TIMEOUT'`) | **PASS** | Marked `FAILED -> ROLLBACK_REQUIRED`, `retryable: true` only after post-execution reconciliation checks partial state. |
| 7 | Duplicate request | `Stage 4.5 / 4.7 / 4.8` (`DUPLICATE_EXECUTION_REQUEST`) | **PASS** | Rejected with HTTP 409; zero duplicate submissions. |
| 8 | Partial provisioning | `gcpInfrastructureExecution.test.ts` (`PARTIALLY_APPLIED`) + `csiimePriority1Execution.test.ts` | **PASS** | Identifies partial changes via checkpoint/reconciliation and produces explicit recovery plan (`resumeProvisioning` or PIAM rollback). |
| 9 | Database connection failure | `server/wp5PersistenceAndHttpErrors.test.ts`, `server/scme/*.test.ts` | **PASS** | Fail-closed HTTP 503 / safe `/readyz` degraded response without leaking DB credentials. |
| 10 | Secret retrieval failure | `server/scme/*.test.ts` (`SCME_FAIL_FAST_ON_BOOT=true`) | **PASS** | Fails fast on missing/unreadable secrets with redacted error output; zero secret values logged. |
| 11 | Reconciliation failure | `gcpInfrastructureExecution.test.ts` (`VERIFICATION_FAILED` / `RECONCILIATION_REQUIRED`) | **PASS** | Prevents `COMPLETED` transition; requires re-reconciliation or PIAM-approved recovery. |

---

## 4. Four-Way Reconciliation & Non-Destructive Drift Detection

CS-IIME compares all four required state dimensions:
1. **Desired State** (`DesiredResourceSpec` / `GcpInfrastructurePlan` canonical hash)
2. **Approved State** (`planIntegrityHash` bound to `CsIimeProjectAuthorizationRecord` & PIAM approval `contractHash`)
3. **Executed State** (Cloud Build execution record + tamper-evident ledger audit entry)
4. **Actual GCP State** (independent live HTTP `GET` readback via GCP REST domain adapters)

All six drift/anomaly classes are detected (`CsIimeDiscoveryService.reconcile()` & `GcpInfrastructureExecutionService.reconcileOperation()`):
- Missing resources (`MISSING`)
- Unapproved resources (`ORPHANED`)
- Configuration drift (`NON_COMPLIANT` / `STATE_DRIFT_DETECTED`)
- Incomplete operations (`PARTIALLY_APPLIED` / `VERIFICATION_PENDING`)
- Duplicate / conflicting resources (`CONFLICTING` / `DUPLICATE_RESOURCE_TARGET`)
- Unauthorised modifications (`OWNERSHIP_UNCERTAIN` / config hash mismatch)

**Non-Destructive Guarantee:** Verified in `Stage 4.2` that reconciliation executes strictly HTTP `GET` operations and **never** automatically triggers destructive remediation.

---

## 5. Rollback vs. Irreversible Containment

- **Reversible Disposable Operations:** Demonstrated in `Stage 4.5 / 4.7 / 4.8` (`executeAuthorizedRollback`). Rollback without PIAM approval fails closed (`ROLLBACK_APPROVAL_REQUIRED`); rollback with independent PIAM human approval transitions `ROLLBACK_REQUIRED -> ROLLED_BACK` and records `rollbackAuditReference`. Live GCP rollback test remains `BLOCKED` pending Phase 4.5 live execution.
- **Irreversible Operations:** Capabilities such as `gcp.cloudsql.standalone_school.provision` carry `rollbackCapability: 'IRREVERSIBLE_REQUIRES_BACKUP_RESTORE'`, and `CsIimeGovernedProjectProvisioningWorkflow` explicitly partitions completed steps into `reversibleStepsCompleted` vs. `irreversibleStepsCompleted` with `manualRecoveryGuidance`, enforcing safe containment and human escalation rather than pretending automated rollback is possible.


---

## 6. Stage 4.1–4.3 Fail-Closed Security, Idempotency & Reconciliation Hardening

The following additional fail-closed controls were implemented and verified in Stage 4.1–4.3 (`server/verification/stage41To43Remediation.test.ts`):
- **Discovery Access-Failure Safety (`server/csiime/discoveryService.ts`):** HTTP 401/403 or permission errors classify targets as `INSPECTION_DENIED`; transient/unavailable errors classify targets as `UNKNOWN` (`confidence: 'UNVERIFIED'`). Neither can ever be misclassified as `MISSING` or auto-planned for `CREATE_NEW`.
- **Adopt-Before-Create Enforcement (`server/csiime/executionPlanner.ts`):** `evaluateAdoptBeforeCreatePlan()` maps every finding deterministically across `ADOPT_EXISTING`, `RECONCILE_EXISTING`, `CREATE_NEW`, `REPLACE_EXISTING`, `DELETE_EXISTING`, `NO_ACTION`, and `BLOCKED`, keeping `INSPECTION_DENIED`/`UNKNOWN`/`CONFLICTING` and unapproved deletions/replacements strictly blocked.
- **Internal Ingress Immutability (`server/csiime/executionPlanner.ts`):** `CsIimeExecutionPlanner.createPlan()` rejects any step attempting to weaken `unified-backend` or `curriculum-scme` ingress to `all` / `INGRESS_TRAFFIC_ALL` / `public` with `FORBIDDEN_INTERNAL_INGRESS_WEAKENING` (HTTP 403).
- **Shell Approval Scope, Separation-of-Duties & Single-Use Consumption (`server/csiime/shellScriptGovernanceService.ts`):** Enforces `approvedTargetScope === request.targetResourceScope`, blocks requester self-approval (`approvedBy === requestedBy`) and AI/automated approving principals, and marks mutating (`apply`/`migrate`/`seed`) reviewed approvals `CONSUMED` upon accepted Cloud Build submission to block replay.
- **Cloud Build Substitution Allowlist (`server/csiime/cloudBuildSubmissionAdapter.ts`):** `ALLOWED_GOVERNED_SUBSTITUTION_KEYS` rejects unexpected substitution keys, shell metacharacters, and conflicting overrides of protected governance substitutions (`UNEXPECTED_BUILD_SUBSTITUTION`).
- **Duplicate Execution & Replay Protection:** Verified HTTP 409 `DUPLICATE_EXECUTION_REQUEST` on repeated `idempotencyKey` in `GcpInfrastructureExecutionService` and single-use consumption across both `ShellScriptGovernanceService` and `PiamVerificationAdapter`.
