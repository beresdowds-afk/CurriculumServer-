# CS-IIME Google Cloud Build Governed Execution Architecture

**Document Status:** Authoritative Execution Architecture (WP3 / WP4 / WP10)  
**Authoritative Adapter:** `server/csiime/cloudBuildExecutionAdapter.ts` (`providerId: 'cloud_build'`, `adapterVersion: 'csiime-cloud-build-v3'`)  
**Execution Control Plane:** Google Cloud Build (`https://cloudbuild.googleapis.com/v1/projects/{project}/locations/{region}/triggers/{trigger}:run`)  

---

## 1. Two-Path CS-IIME Architecture Overview

CS-IIME separates **Path A (Direct Read-Only / Control-Plane Evaluation)** from **Path B (Governed Infrastructure Execution)**, with Google Cloud Build as the **sole authoritative Path B execution engine**:

- **Path A (In-Process Governance Evaluation)**: Plan compilation, CFIPRE readiness checks, policy/tenant scope verification, immutable SHA-256 contract sealing, PIAM authorization validation, and audit trail chaining. Never performs unapproved mutations.
- **Path B (Google Cloud Build Governed Execution)**: Executes approved infrastructure changes through `CloudBuildExecutionAdapter` targeting strictly two canonical Cloud Build manual triggers in `europe-west1`:
  - **Tier B Standard Privileged Execution**: `curriculum-csiime-governed-execution` (`deploy/cloud-build/csiime-governed-execution.cloudbuild.yaml`)
  - **Tier C Destructive Decommission**: `curriculum-csiime-destructive-decommission` (`deploy/cloud-build/csiime-destructive-decommission.cloudbuild.yaml`)

Legacy GitHub Actions dispatch (`GitHubActionsExecutionAdapter`, `provider: 'github_actions'`, `/api/v1/csiime/github/*`) is permanently eliminated and fails closed with HTTP `410 Gone` (`GITHUB_ACTIONS_EXECUTION_RETIRED` / `LEGACY_EXECUTION_PLATFORM_RETIRED`).

---

## 2. Mandatory 12-Field Execution Contract Envelope (WP3)

Defined in `packages/shared-types/src/csiime.ts` (`CsIimeCloudBuildExecutionContractEnvelope`) and generated/verified by `server/csiime/cloudBuildExecutionAdapter.ts`:

| # | Field Name | Type / Constraint | Security Purpose |
|---|---|---|---|
| 1 | `executionId` | `string` (UUID) | Unique execution correlation identifier across CS-IIME, PIAM, and Cloud Build |
| 2 | `requestingPrincipal` | `string` | Authenticated human or control-plane principal initiating the operation |
| 3 | `callingServiceIdentity` | `string` | Verified service account or service identity invoking CS-IIME |
| 4 | `targetExecutionPlatform` | `'GOOGLE_CLOUD_BUILD'` (literal) | Hard-binds execution exclusively to Google Cloud Build; rejects any other platform |
| 5 | `operationCategory` | `string` | Classifies Tier B privileged provisioning vs Tier C destructive decommission vs DB provisioning |
| 6 | `resourceScope` | `readonly string[]` | Explicit allowlist of target GCP resources/projects permitted for this run |
| 7 | `tenantBinding` | `{ tenantId: string; isolationMode: string; targetProjectId?: string }` | Prevents cross-tenant infrastructure mutation and enforces standalone tenant isolation |
| 8 | `requestedPermissions` | `readonly string[]` | Least-privilege IAM permissions required for the approved step set |
| 9 | `approvalRequirements` | `{ humanApprovalRequired: boolean; dualControlRequired: boolean; preventSelfReview: boolean; requiredApproverRoles: readonly string[]; separateDestructiveConfirmationRequired: boolean }` | Enforces mandatory human approval, dual control, and Tier C destructive confirmation |
| 10 | `authorizationDecision` | `{ decisionId: string; piamVerdict: string; approvedBy?: string; approvedAt?: string; expiresAt?: string }` | Cryptographically/record-bound independent PIAM decision |
| 11 | `executionStatus` | `string` | Authoritative lifecycle state (`PENDING_APPROVAL`, `DISPATCHED`, `CLAIMED`, `SUCCEEDED`, `FAILED`, `MANUAL_RECOVERY_REQUIRED`, `CANCELLED`) |
| 12 | `auditCorrelationId` | `string` | End-to-end tamper-evident hash-chain correlation ID across CS-IIME, PIAM, and Cloud Build logs |

Every sealed contract is hashed with SHA-256 (`contractSha256`) and validated before claim and reconciliation; any tampering fails closed.

---

## 3. Ten-Step Governed Execution Lifecycle (WP4)

```
Human Operator / Control Plane
  -> [1] Plan Compilation & Tenant/Scope Validation (CS-IIME)
  -> [2] Shell Governance Verification (baseline SHA-256 & policy check)
  -> [3] Independent PIAM Authorization & Dual-Control Approval (preventSelfReview = true)
  -> [4] Immutable 12-Field Contract Sealing (SHA-256) & Trigger Protection Validation
  -> [5] CloudBuildExecutionAdapter Dispatch to Google Cloud Build Trigger API
         (curriculum-csiime-governed-execution OR curriculum-csiime-destructive-decommission)
  -> [6] Native Google Cloud Build Human Approval Gate (approvalConfig.approvalRequired: true)
  -> [7] Worker Startup (scripts/csiime-worker/governed-worker.mjs) & Atomic Single-Use Lease Claim
         (POST /api/v1/csiime/cloud-build/runs/:dispatchId/claim — replay returns HTTP 409)
  -> [8] Contract SHA-256 Verification & Typed Target Adapter Execution against GCP
  -> [9] Live Provider Readback Verification & HMAC-SHA256 Signed Evidence Generation
  -> [10] Evidence Reconciliation (POST /api/v1/csiime/cloud-build/runs/:dispatchId/reconcile)
          -> Hash-Chained Audit Log Closure (or MANUAL_RECOVERY_REQUIRED on partial failure)
```

### Key Failure & Hardening Invariants
- **Dual Control & Anti-Self-Approval**: `requestingPrincipal` cannot equal `approvedBy` (`preventSelfReview: true`).
- **Trigger Protection Validation**: Dispatch fails closed with `TRIGGER_PROTECTION_INVALID` if the target trigger lacks `approvalConfig.approvalRequired: true`, allows pull requests, or is bound to a forbidden SA (`vertex-express`, runtime SAs, or default Cloud Build/Compute SAs).
- **Atomic Single-Use Claim & Replay Protection**: Claiming a dispatch acquires an exclusive lease tied to the specific `cloudBuildId` and `claimToken`. A second claim attempt or replay returns HTTP `409 Conflict`.
- **HMAC-SHA256 Signed Evidence**: Worker evidence payloads are signed using timing-safe HMAC-SHA256 (`crypto.timingSafeEqual`) bound to `dispatchId`, `executionId`, `contractSha256`, and verified provider readback records.
- **Partial Failure Safety**: If any step succeeds and a subsequent step fails without clean rollback, reconciliation transitions the execution to `MANUAL_RECOVERY_REQUIRED` and preserves full evidence for operator recovery.
- **Worker Authentication Isolation**: `isWorkerEndpoint()` in `server/csiime/routes.ts` scopes `CSIIME_WORKER_TOKEN` exclusively to `GET /contracts/:contractId`, `POST /cloud-build/runs/:dispatchId/claim`, and `POST /cloud-build/runs/:dispatchId/reconcile`. Worker tokens are rejected on admin/dispatch routes and on all retired `/github/*` routes.

---

## 4. Canonical HTTP API Surface (`server/csiime/routes.ts`)

### Active Authoritative Cloud Build Routes
| Method | Endpoint | Caller Auth | Purpose |
|---|---|---|---|
| `POST` | `/api/v1/csiime/cloud-build/dispatch` | Authenticated Admin + PIAM | Validate trigger protection, dual-control approval, and dispatch Google Cloud Build manual trigger |
| `GET` | `/api/v1/csiime/cloud-build/runs/:dispatchId` | Authenticated Admin | Retrieve Cloud Build dispatch record, contract envelope, and reconciliation status |
| `POST` | `/api/v1/csiime/cloud-build/runs/:dispatchId/approval` | Authenticated Approver (non-requester) | Record explicit human approval decision (enforces `preventSelfReview`) |
| `POST` | `/api/v1/csiime/cloud-build/runs/:dispatchId/claim` | `CSIIME_WORKER_TOKEN` (timing-safe) | Atomic single-use lease claim by Cloud Build governed worker |
| `POST` | `/api/v1/csiime/cloud-build/runs/:dispatchId/reconcile` | `CSIIME_WORKER_TOKEN` (timing-safe) | Verify HMAC-SHA256 signed evidence, provider readback, and finalize execution state |
| `POST` | `/api/v1/csiime/cloud-build/runs/:dispatchId/cancel` | Authenticated Admin | Cancel pending/unclaimed Cloud Build dispatch and append audit event |

### Permanently Retired Legacy Routes (Fail-Closed HTTP 410 Gone)
All 6 legacy routes (`/api/v1/csiime/github/dispatch`, `/github/runs/:dispatchId`, `/github/runs/:dispatchId/environment-approval`, `/github/runs/:dispatchId/claim`, `/github/runs/:dispatchId/reconcile`, `/github/runs/:dispatchId/cancel`) permanently return HTTP `410` with error code `GITHUB_ACTIONS_EXECUTION_RETIRED`.

---

## 5. Verification Coverage

Verified by automated repository test suites:
- `server/csiime/csiimeTwoPathGoverned.test.ts` (12-field contract envelope, trigger protection validation, dual-control approval, atomic claim, replay protection, HMAC verification, `MANUAL_RECOVERY_REQUIRED`)
- `server/csiime/csiimeHardeningRemediation.test.ts` (Priorities 1–11 hardening invariants across Cloud Build worker endpoints)
- `server/csiime/csiimeResidualRemediation.test.ts` (Cloud Build adapter step governance)
- `server/verification/cloudBuildPrivilegedExecution.test.ts` (Tier B/C trigger alignment, Path B Cloud Build dispatch/claim/reconcile)
- `server/verification/githubActionsRetirementGovernance.test.ts` (negative runtime assertions verifying HTTP 410 on all `/github/*` routes and worker/engine rejection of `github_actions`)
