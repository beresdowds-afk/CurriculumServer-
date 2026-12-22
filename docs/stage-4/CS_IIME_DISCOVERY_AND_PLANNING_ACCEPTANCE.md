# Phase 4.2 — CS-IIME Discovery and Planning Acceptance

**Project:** Curriculum Server (`beresdowds-afk/CurriculumServer-`)  
**Target GCP Project:** `curious-subject-477114-e4` (`797788066041`, `europe-west1`)  
**Evidence Scope:** Repository source code, modular adapters, and `REPOSITORY_MOCKED_ACCEPTANCE` test runs (live GCP API discovery remains `BLOCKED` on authenticated GCP credentials in AI Studio).

---

## 1. Authoritative Implementation Components

| Responsibility | Repository Source File(s) | Verification Status |
| :--- | :--- | :--- |
| Read-only Discovery & Reconciliation Engine | `server/csiime/discoveryService.ts` | Verified (mocked transport) |
| Deterministic DAG Execution Planner & Canonical SHA-256 Plan Hashing | `server/csiime/executionPlanner.ts` | Verified (unit & Stage 4 tests) |
| GCP Capability Registry (12 domains, 34 capabilities) | `server/csiime/gcpCapabilityRegistry.ts` | Verified (unit & Stage 4 tests) |
| Modular GCP Domain & REST Resource Adapters | `server/csiime/gcpDomainAdapters.ts`, `server/csiime/gcpResourceAdapters.ts`, `server/csiime/providerAdapters.ts` | Verified (mocked REST transport) |
| Project Authorization & Least-Privilege Guard | `server/csiime/authorizationGovernance.ts` | Verified (unit & Stage 4 tests) |

---

## 2. Resource Coverage Across All 11 Required Infrastructure Areas

| # | Required GCP Resource Area (Section 8) | CS-IIME Adapter / Capability Coverage | Live GCP Discovery Status |
| :-: | :--- | :--- | :--- |
| 1 | **Cloud Run services** | `gcp.cloudrun.inspect`, `GcpCloudRunDomainAdapter`, `GcpCloudRunServiceResourceAdapter` | `BLOCKED` (no live GCP credentials) |
| 2 | **Cloud Run Jobs** | `GcpCloudRunJobResourceAdapter`, `scripts/verify-cloud-run-jobs.sh` | `BLOCKED` (no live GCP credentials) |
| 3 | **Service accounts** | `gcp.iam.service_account.inspect`, `GcpServiceAccountResourceAdapter` | `BLOCKED` (no live GCP credentials) |
| 4 | **IAM bindings** | `gcp.iam.policy.inspect`, `GcpIamBindingResourceAdapter`, `GcpIamDomainAdapter` | `BLOCKED` (no live GCP credentials) |
| 5 | **Artifact Registry repositories** | `gcp.artifact_registry.inspect`, `GcpArtifactRegistryDomainAdapter` | `BLOCKED` (no live GCP credentials) |
| 6 | **Cloud Build triggers** | `gcp.cloudbuild.inspect`, `GoogleCloudBuildApiClient.getTriggerProtection()` | `BLOCKED` (no live GCP credentials) |
| 7 | **Secret Manager resource metadata** | `gcp.secret_manager.metadata.inspect` (strictly metadata-only; zero secret payload reads) | `BLOCKED` (no live GCP credentials) |
| 8 | **Cloud KMS metadata** | `gcp.kms.metadata.inspect` (metadata only; cryptographic operations exclusive to SCME) | `BLOCKED` (no live GCP credentials) |
| 9 | **VPCs and subnetworks** | `gcp.networking.inspect`, `GcpNetworkingDomainAdapter` (VPC, subnets, Serverless VPC Access) | `BLOCKED` (no live GCP credentials) |
| 10 | **Database resource arrangements** | `gcp.cloudsql.inspect` (standalone/approved Cloud SQL only; central DB preserved on Supabase) | `BLOCKED` (no live GCP credentials) |
| 11 | **Relevant Cloud Workflows** | Read-only inspection via `deploy/provision-curriculum-gcp-foundation.sh` (`gcloud workflows list`); no repository workflow YAML definitions exist yet | `BLOCKED` (no live GCP credentials & missing repo workflow definitions) |

---

## 3. Discovery Classification Semantics

`CsIimeDiscoveryService.reconcile()` classifies every inspected resource into deterministic, non-mutating states without ever auto-creating missing resources or auto-remediating drift:

- **Existing (Compliant):** `COMPLIANT` — resource observed in GCP with verified ownership matching desired config hash.
- **Missing:** `MISSING` — resource absent in provider; recommends creating via a reviewed CS-IIME execution plan without creating during discovery.
- **Adoptable (Unowned Existing):** `OWNERSHIP_UNCERTAIN` — resource exists in provider without CS-IIME ownership metadata; halts blind creation and recommends verified adoption.
- **Configuration Drift / Requiring Modification:** `NON_COMPLIANT` — owned resource configuration hash diverges from desired specification; recommends a reviewed update plan without auto-remediation.
- **Unapproved / Out-of-Scope:** `ORPHANED` (present in provider but undeclared in desired state) and `CONFLICTING` (cross-tenant collision — halts immediately).

---

## 4. Mandatory 7-Case Planning Acceptance Results

Executed in `server/verification/stage4OperationalAcceptance.test.ts` (`Stage 4.2: Discovery & Planning covers all 7 mandatory planning cases without auto-creating missing resources`) and complemented by `server/csiime/csiimeAcceptance.test.ts` and `server/csiime/gcpInfrastructureExecution.test.ts`:

| Case | Scenario | Repository Test Result | Proof / Enforcement Mechanism |
| :-: | :--- | :--- | :--- |
| 1 | Discovery of an existing resource | **PASS (Mocked)** | `CsIimeDiscoveryService.discoverResources()` issues strictly HTTP `GET` requests and persists observed state in `cs_iime_resource_inventory`. |
| 2 | Adoption of an existing resource | **PASS (Mocked)** | Existing resource `legacy-unadopted-svc` lacking CS-IIME ownership labels is classified `OWNERSHIP_UNCERTAIN` with adopt-before-create guidance rather than blind recreation. |
| 3 | Proposed creation of a missing resource | **PASS (Mocked)** | `missing-stage4-svc` returns `404` -> classified `MISSING`, zero `POST` calls during discovery, and produces a reviewable `PLANNED` DAG step (`immutable: false`) prior to approval/execution. |
| 4 | Proposed configuration change | **PASS (Mocked)** | `drifted-svc` update step validated in topological order with mandatory `verificationProcedure` and `recoveryStrategy`. |
| 5 | Detection of unapproved drift | **PASS (Mocked)** | `drifted-svc` classified `NON_COMPLIANT` and `orphaned-temp-bucket` classified `ORPHANED` with zero mutating API calls. |
| 6 | Rejection of a plan targeting the wrong project | **PASS (Mocked)** | Plan targeting `unapproved-foreign-project-999` fails `CsIimeExecutionPlanner.validatePlan()` (`valid: false`, `PROJECT_NOT_AUTHORIZED`). |
| 7 | Rejection of an operation requiring out-of-scope permissions | **PASS (Mocked)** | Plan requesting `roles/owner` fails closed immediately in `CsIimeExecutionPlanner.createPlan()` with `FORBIDDEN_BROAD_IAM_ROLE`. |

---

## 5. Remaining Live GCP Acceptance Prerequisite

To promote Phase 4.2 from `REPOSITORY_MOCKED_ACCEPTANCE` to live `Operationally verified`, run read-only CS-IIME discovery against `curious-subject-477114-e4` (`europe-west1`) using an authenticated read-only identity (`scme-build-validator@curious-subject-477114-e4.iam.gserviceaccount.com`) and record the returned resource inventory snapshot without executing any mutating operations.


---

## 6. Stage 4.2 Remediation & Prerequisite Closure Addendum

### 6.1 CS-IIME 12-Stage Lifecycle Audit (Part E1)
| Stage | Authoritative Module(s) | Validation & Fail-Closed Behaviour | Verification Status |
| :--- | :--- | :--- | :--- |
| 1. Discovery | `server/csiime/discoveryService.ts`, `providerAdapters.ts`, `gcpDomainAdapters.ts` | Strictly read-only HTTP `GET`; records per-target failures as `INSPECTION_DENIED` or `UNKNOWN` (never `MISSING`). | `PASS_REPOSITORY_VERIFIED` (Live: `BLOCKED_LIVE_AUTHORIZATION`) |
| 2. Inventory Normalization | `ledgerRepository.ts`, `packages/shared-types/src/csiime.ts` | Normalizes provider-observed resources into `CsIimeDiscoveredResource` with SHA-256 `observedConfigHash` and `evidenceSource`. | `PASS_REPOSITORY_VERIFIED` |
| 3. Desired-State Definition | `discoveryService.ts` (`DesiredResourceSpec`) | Canonical SHA-256 `desiredConfigHash` bound to provider, resourceType, projectId, region, and tenantId. | `PASS_REPOSITORY_VERIFIED` |
| 4. Existing-Resource Adoption | `executionPlanner.ts` (`evaluateAdoptBeforeCreatePlan`) | Unadopted resources (`OWNERSHIP_UNCERTAIN`) map strictly to `ADOPT_EXISTING`; never blindly recreated. | `PASS_REPOSITORY_VERIFIED` |
| 5. Dependency Resolution | `executionPlanner.ts` (`topologicalSortSteps`) | Kahn's algorithm with deterministic lexical tie-breaking; rejects cycles (`CIRCULAR_DEPENDENCY`), unknown deps, duplicate targets. | `PASS_REPOSITORY_VERIFIED` |
| 6. Infrastructure Planning | `executionPlanner.ts` (`CsIimeExecutionPlanner`) | Deterministic canonical SHA-256 `planHash`; immutable upon approval; blocks internal-ingress weakening (`FORBIDDEN_INTERNAL_INGRESS_WEAKENING`). | `PASS_REPOSITORY_VERIFIED` |
| 7. Risk Classification | `piamVerificationAdapter.ts`, `gcpCapabilityRegistry.ts` | Classifies operations into `low`/`medium`/`high`/`critical`; escalates production mutations, IAM, project creation, destructive ops. | `PASS_REPOSITORY_VERIFIED` |
| 8. Authorization Identification | `piamGovernanceBridge.ts`, `authorizationGovernance.ts` | Enforces policy version, active principal, MFA, least-privilege roles, approved execution identity, project authorization. | `PASS_REPOSITORY_VERIFIED` |
| 9. Execution Eligibility | `shellScriptGovernanceService.ts`, `gcpInfrastructureExecutionService.ts` | Evaluates script SHA-256, baseline, scope, SoD, expiry, revocation, single-use consumption, CFIPRE readiness before dispatch. | `PASS_REPOSITORY_VERIFIED` |
| 10. Cloud Build Contract Prep | `cloudBuildSubmissionAdapter.ts` | Strict 16-precondition check, `ALLOWED_GOVERNED_SUBSTITUTION_KEYS` allowlist, trigger protection (`approvalRequired=true`). | `PASS_REPOSITORY_VERIFIED` (Live: `BLOCKED_LIVE_AUTHORIZATION`) |
| 11. Post-Execution Verification | `gcpInfrastructureExecutionService.ts` (`monitorOperation`, `reconcileOperation`) | `BUILD_SUCCEEDED` never equals `INFRASTRUCTURE_VERIFIED`; independent readback required before `COMPLETED`. | `PASS_REPOSITORY_VERIFIED` (Live: `BLOCKED_LIVE_AUTHORIZATION`) |
| 12. Reconciliation & Audit | `ledgerRepository.ts`, `discoveryService.ts` | Tamper-evident hash-chained audit ledger with secret redaction and 4-way reconciliation. | `PASS_REPOSITORY_VERIFIED` |

### 6.2 Access-Failure-Safe Discovery & 7-Action Adopt-Before-Create Enforcement (Parts E2–E4)
- **Discovery Safety Hardening (`server/csiime/discoveryService.ts` & `packages/shared-types/src/csiime.ts`):**
  - Added `INSPECTION_DENIED` (HTTP 401/403, permission denied) and `UNKNOWN` (transient/network/missing-adapter failures) to `CsIimeReconciliationStatus`, along with `CsIimeDiscoveryProvenance` (`source`, `inspectedAt`, `confidence: 'HIGH' | 'MEDIUM' | 'LOW' | 'UNVERIFIED'`, optional `errorCode`).
  - `discoverResources()` persists per-target inspection failures so `reconcile()` NEVER misclassifies an uninspectable resource as `MISSING` and records `outcome: 'blocked'` in the audit ledger.
- **Deterministic 7-Action Adopt-Before-Create Classifier (`evaluateAdoptBeforeCreatePlan` in `server/csiime/executionPlanner.ts`):**
  - `COMPLIANT` -> `NO_ACTION`
  - `OWNERSHIP_UNCERTAIN` -> `ADOPT_EXISTING` (requires PIAM + human approval; never `CREATE_NEW`)
  - `NON_COMPLIANT` -> `RECONCILE_EXISTING` (or `REPLACE_EXISTING` only with explicit opt-in + PIAM + human approval)
  - `MISSING` (`confidence !== 'UNVERIFIED'`) -> `CREATE_NEW` (or `BLOCKED` if `confidence === 'UNVERIFIED'`)
  - `ORPHANED` -> `BLOCKED` by default (or `DELETE_EXISTING` only with explicit decommissioning opt-in + PIAM + human approval)
  - `INSPECTION_DENIED` / `UNKNOWN` / `CONFLICTING` -> `BLOCKED` (fail-closed)
- **Internal Ingress Protection (`Part C5`):** `CsIimeExecutionPlanner.createPlan()` fails closed with `FORBIDDEN_INTERNAL_INGRESS_WEAKENING` (HTTP 403) on any plan attempting to set `ingress` to `all` / `INGRESS_TRAFFIC_ALL` / `public` on `unified-backend` or `curriculum-scme`.
- Verified in `server/verification/stage41To43Remediation.test.ts` (`5/5 PASS`).

### 6.3 Private Backend Connectivity Prerequisite Design (Part E8 — `BLOCKED_LIVE_AUTHORIZATION`)
Grounded in `deploy/cloud-run/unified-backend-service.yaml` (`run.googleapis.com/ingress: internal`, `serviceAccountName: backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com`, `/healthz`) and `deploy/cloud-build/deploy-unified-backend.cloudbuild.yaml`:
- **Invariant:** `unified-backend` MUST retain `run.googleapis.com/ingress: internal` and `--no-allow-unauthenticated`. Public ingress workarounds are permanently prohibited.
- **Option Evaluation:**
  1. **Direct VPC Egress on frontend services + Private Cloud Build Worker Pool (Recommended Smallest Suitable Architecture):** Eliminates separate Serverless VPC Access connector VM overhead for Cloud Run frontends while giving Cloud Build validation/deploy pipelines private RFC1918 reachability to internal Cloud Run (`*.run.app` via Private Google Access) in `europe-west1`.
  2. **Serverless VPC Access Connector:** Viable alternative if legacy subnet constraints apply, but incurs always-on connector instance cost (`e2-micro` x min 2 instances) and still does not give default public Cloud Build pools internal access without a Private Worker Pool.
  3. **Dedicated Private Probe Cloud Run Job (`curriculum-internal-probe`):** Optional lightweight alternative if Private Cloud Build Worker Pool cost is deferred — Cloud Build triggers an internal-VPC Cloud Run Job authenticated via Google OIDC that calls `https://unified-backend-<hash>-ew.a.run.app/healthz` and returns structured JSON status.
- **Recommended Minimal Design (Direct VPC Egress + Private Cloud Build Worker Pool OR OIDC Private Probe Job):**
  - **Network Path:** Cloud Build Private Worker Pool in `europe-west1` (peered `/24` RFC1918 range to project VPC with Private Google Access enabled) -> HTTPS `GET https://<unified-backend-internal-url>/healthz` (with `Authorization: Bearer <Google OIDC ID token>` for audience `<unified-backend-url>`).
  - **Service Identities & Minimum IAM:**
    - Probe/deploy caller: `curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com` (for post-deploy probe) or `scme-build-validator@curious-subject-477114-e4.iam.gserviceaccount.com` (for read-only validation) granted strictly `roles/run.invoker` on `unified-backend` ONLY (never project-wide).
    - Frontend callers (`cs-frontend-runtime`, `cf-frontend-runtime`): Direct VPC egress subnet attachment + `roles/run.invoker` on `unified-backend`.
  - **DNS & Routing:** Cloud DNS private response policy / Private Google Access (`private.googleapis.com` `199.36.153.8/30`) routing `*.run.app` privately inside VPC.
  - **Probe Contract:** Authenticated `GET /healthz` expecting HTTP `200` within 5s (plus negative check verifying unauthenticated request returns HTTP `403` and external public probe returns `404`/`403` confirming internal-only ingress).
  - **Failure Modes:** Missing Private Google Access (timeout), wrong OIDC audience (`401`), missing `roles/run.invoker` (`403`), accidental ingress drift (caught by Cloud Build manifest & IAM post-deploy verification).
  - **Approval Required:** Explicit GCP Networking & PIAM human approval before creating VPC peering/worker pool or attaching Direct VPC egress. Zero networking resources were created in this session.
