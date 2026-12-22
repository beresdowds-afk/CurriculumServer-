# Phase 4.6 — Provisioning Component Acceptance

**Project:** Curriculum Server (`beresdowds-afk/CurriculumServer-`)  
**Target GCP Project:** `curious-subject-477114-e4` (`797788066041`, `europe-west1`)  
**Overall Component Acceptance Status:** **`BLOCKED` (Missing Source-to-Container Build, Entrypoint & Cloud Workflows Contracts)**

---

## 1. Critical Implementation Boundary & Prerequisite Blockers (Section 12)

Inspection of the current repository confirms that the historical Stage 2/3 build-contract gaps remain **unresolved** and are formally classified as **earlier-stage prerequisite blockers** (per Section 12, Stage 4 did **not** invent container entrypoints, substitute unrelated frontend images, or fabricate Cloud Run Job manifests):

| Provisioning Component | Canonical Runtime Identity | Repository Implementation Present | Missing Prerequisite Blocker | Classification |
| :--- | :--- | :--- | :--- | :--- |
| **`curriculum-provisioning-agent`** (Cloud Run Service) | `provisioning-agent-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | In-process library `server/cipaAgentService.ts`; formal blocker status `BLOCKED_PREREQUISITES_NOT_SATISFIED` in `scripts/cloudbuild/deploymentHelpers.ts` & `deploy/cloud-build/deployment-triggers.yaml` | No standalone HTTP/worker entrypoint, no `apps/provisioning-agent/Dockerfile`, no build script in `package.json`, no Cloud Run service YAML manifest | `BLOCKED` |
| **`curriculum-project-factory`** (Cloud Run Job) | `project-factory@curious-subject-477114-e4.iam.gserviceaccount.com` | In-process workflow logic in `server/csiime/projectProvisioningWorkflow.ts` & `server/gcpProvisioningEngine.ts`; SA scope registered in `scripts/cloudbuild/privilegedExecutionHelpers.ts` | No standalone Job entrypoint, no Dockerfile, no `deploy/cloud-run/curriculum-project-factory-job.yaml`, no Cloud Build image-publish pipeline | `BLOCKED` |
| **`curriculum-infrastructure-deployer`** (Cloud Run Job) | `infrastructure-deployer@curious-subject-477114-e4.iam.gserviceaccount.com` | In-process adapter & deployment logic in `server/csiime/projectProvisioningWorkflow.ts`, `server/csiime/gcpResourceAdapters.ts`, `server/provisioning/schoolProvisioningLifecycle.ts` | No standalone Job entrypoint, no Dockerfile, no `deploy/cloud-run/curriculum-infrastructure-deployer-job.yaml`, no Cloud Build image-publish pipeline | `BLOCKED` |
| **`curriculum-domain-manager`** (Cloud Run Job) | `domain-manager@curious-subject-477114-e4.iam.gserviceaccount.com` | In-process registrar & DNS TXT verification adapters in `server/domains/registrarAdapters.ts`, `server/csiime/providerAdapters.ts` (`DomainDnsExecutionAdapter`) | No standalone Job entrypoint, no Dockerfile, no `deploy/cloud-run/curriculum-domain-manager-job.yaml`, no Cloud Build image-publish pipeline | `BLOCKED` |
| **Cloud Workflows Provisioning Orchestrator** | `provisioning-orchestrator@curious-subject-477114-e4.iam.gserviceaccount.com` | Read-only inventory command in `deploy/provision-curriculum-gcp-foundation.sh` (`gcloud workflows list`) | No `.workflows.yaml` / `.workflows.json` orchestration definition file in repository; live GCP workflows uninspectable without GCP auth | `BLOCKED` |

> **Verification Guard:** `server/verification/stage4OperationalAcceptance.test.ts` (`Stage 4.6`) explicitly asserts that `PROVISIONING_AGENT_REGISTRATION_STATUS.status === 'BLOCKED_PREREQUISITES_NOT_SATISFIED'` and that no fake Dockerfiles or Job manifests were invented.

---

## 2. In-Process Application Contract Verification (Mocked / Unit Level)

Although standalone Cloud Run Job execution is `BLOCKED`, the underlying repository orchestration logic was verified against existing unit and acceptance test suites (`server/csiime/csiimePriority1Execution.test.ts`, `server/csiime/csiimeAcceptance.test.ts`, `server/provisioning/endToEndSchoolProvisioning.test.ts`, `server/provisioning/fiveSuitesProvisioningAcceptance.test.ts`):

### 2.1 Project Factory Contract (`server/csiime/projectProvisioningWorkflow.ts` Steps 1–8)
- **Valid approved request & identity validation:** Enforces PIAM approval ID, requester != human approver, and safe project ID regex (`assertSafeProjectId`).
- **Organisation / folder placement:** Validates `organizationOrFolder` via `assertSafeParentResource`.
- **Create vs. existing-project adoption:** Step 3 discovers existing project before Step 4 creation (`projectExistedBeforeRun`); adopts if present.
- **Duplicate request handling:** Checks `idempotencyKey` against persisted checkpoints and acquires workflow-level concurrency lease (`csiime:workflow:project:<projectId>`).
- **Project ID & project number reporting:** Step 5 independently verifies `ACTIVE` state and captures project number before billing association.
- **Failure handling:** Persists durable checkpoint with `failureCode`/`failureMessage`, reversible vs. irreversible step classification, and manual recovery guidance.

### 2.2 Infrastructure Deployer Contract (`server/csiime/projectProvisioningWorkflow.ts` Steps 9–20)
- **Approved target project & specification:** Rejects unauthorized projects (`PROJECT_NOT_AUTHORIZED`) and cross-tenant targets (`CROSS_TENANT_STEP_TARGET`).
- **Required API configuration:** Step 9 enables required APIs via Service Usage v1 `batchEnable`; Step 10 independently verifies enabled state.
- **Service account & IAM configuration:** Steps 11–13 create least-privilege SAs with zero user-managed JSON keys, reject `roles/owner` and `roles/editor`, and verify effective IAM bindings.
- **Resource creation & verification:** Steps 14–18 provision and independently verify Cloud SQL, Artifact Registry, and bootstrap resources.
- **Idempotent retry:** `resumeProvisioning` skips already-`COMPLETED` steps on restart.

### 2.3 Domain Manager Contract (`server/domains/registrarAdapters.ts` & `DomainDnsExecutionAdapter`)
- **Domain ownership validation:** Verifies DNS TXT ownership challenge via `DnsTxtResolver` before mapping.
- **Approved DNS operation & preservation of unrelated records:** Scoped record upserts without deleting unrelated zone records; failure reporting and safe retry verified in domain routing tests.
- **Live Cloud Run domain mapping & managed TLS certificate verification:** `BLOCKED` pending standalone `curriculum-domain-manager` Job build contract and live GCP access.

### 2.4 Orchestration & Privilege Separation Contract
- `deploy/provision-curriculum-gcp-foundation.sh` (lines 924–926) and `deploy/cloud-build/privileged-execution-triggers.yaml` (lines 99–105) confirm `project-factory`, `infrastructure-deployer`, `domain-manager`, and `provisioning-orchestrator` remain strictly separated from application runtimes and receive zero blanket project administrator grants.
- Cloud Workflows must check Job execution completion status (not merely submission) before advancing; verifying this live requires authoring and deploying the missing Cloud Workflows YAML definition under separate implementation approval.

---

## 3. Required Separate Implementation Actions to Unblock Phase 4.6

1. Obtain separate architectural approval to create dedicated standalone container entrypoints, Dockerfiles, and Cloud Run manifests for `curriculum-provisioning-agent`, `curriculum-project-factory`, `curriculum-infrastructure-deployer`, and `curriculum-domain-manager`.
2. Author and version-control the Cloud Workflows YAML definition orchestrating Project Factory -> Infrastructure Deployer -> Domain Manager with explicit Job execution-result polling and PIAM/CS-IIME checkpoints.
3. Publish immutable `@sha256:` images via dedicated Cloud Build pipelines and run isolated non-production Job execution acceptance tests in `curious-subject-477114-e4` (`europe-west1`).


---

## 4. Stage 4.2 Detailed 4-Component Prerequisite Inventory & Contract Proposals (Parts E5–E7)

### 4.1 Per-Component Readiness Matrix (Grounded in Repository Inspection)

| Criterion | `curriculum-provisioning-agent` (Cloud Run Service) | `curriculum-project-factory` (Cloud Run Job) | `curriculum-infrastructure-deployer` (Cloud Run Job) | `curriculum-domain-manager` (Cloud Run Job) |
| :--- | :--- | :--- | :--- | :--- |
| **Dedicated app/service source** | In-process planning library only (`server/cipaAgentService.ts`, in-memory `Map`) | In-process 20-step workflow library (`server/csiime/projectProvisioningWorkflow.ts`) | In-process execution engine (`server/csiime/gcpInfrastructureExecutionService.ts`, `operationAdapters.ts`) | In-process DNS/domain reconciliation (`server/domains/*`, `server/csiime/gcpDomainAdapters.ts`) |
| **Verified standalone entrypoint** | **MISSING** (`BLOCKED_PREREQUISITE`) | **MISSING** (`BLOCKED_PREREQUISITE`) | **MISSING** (`BLOCKED_PREREQUISITE`) | **MISSING** (`BLOCKED_PREREQUISITE`) |
| **Dedicated Dockerfile** | **MISSING** | **MISSING** | **MISSING** | **MISSING** |
| **Cloud Build build config** | **MISSING** (trigger stub `curriculum-provisioning-agent-deploy` formally `BLOCKED_PREREQUISITES_NOT_SATISFIED` in `scripts/cloudbuild/deploymentHelpers.ts`) | **MISSING** | **MISSING** | **MISSING** |
| **Cloud Run Service / Job YAML** | **MISSING** | **MISSING** | **MISSING** | **MISSING** |
| **Runtime SA & IAM spec** | Defined (`provisioning-agent-runtime`) in `provision-curriculum-gcp-foundation.sh` & `identityAndWifGovernance.ts` | Defined (`project-factory`) in `privilegedExecutionHelpers.ts` & foundation script | Defined (`infrastructure-deployer`) in foundation script | Defined (`domain-manager`) in `privilegedExecutionHelpers.ts` & foundation script |
| **Auth, PIAM & CS-IIME wiring** | Proposed in `cipaAgentService.ts`; standalone HTTP OIDC/PIAM wiring **MISSING** | Integrated in `projectProvisioningWorkflow.ts` (in-process) | Integrated in `gcpInfrastructureExecutionService.ts` (in-process) | Integrated in `gcpDomainAdapters.ts` + DNS TXT verifier (in-process) |
| **Retry, idempotency & compensation** | **MISSING** durable store (in-memory `Map`) | Implemented in-process (`idempotencyKey`, checkpoints, `resumeProvisioning`, reversible vs irreversible split) | Implemented in-process (`DUPLICATE_EXECUTION_REQUEST`, 16-state machine, authorized rollback) | Implemented in-process (idempotent DNS upsert, safe retry) |
| **Unit / repository tests** | `src/services/cipaApiClient.test.ts` (client only) | `server/csiime/csiimePriority1Execution.test.ts` | `server/csiime/gcpInfrastructureExecution.test.ts`, `stage41To43Remediation.test.ts` | `server/domains/*.test.ts`, `server/csiime/*.test.ts` |
| **Live deployment state** | `BLOCKED_PREREQUISITE` (never reuse frontend/backend image) | `BLOCKED_PREREQUISITE` (live Job image unverified; requires dedicated runtime) | `BLOCKED_PREREQUISITE` | `BLOCKED_PREREQUISITE` |

### 4.2 Proposed Minimal Safe Runtime Contracts (Marked for Engineering Approval — Not Invented Silently)
Per Parts C6 and E6, no container entrypoints, Dockerfiles, or Job manifests were invented without approval. The minimal runtime contracts proposed for engineering sign-off are:
1. **Provisioning Agent (`apps/provisioning-agent/server.ts` — proposed):** Internal-only Cloud Run service (`--ingress=internal`, `provisioning-agent-runtime`), Google OIDC caller verification (`backend-runtime` only), durable PostgreSQL request state (replacing in-memory `Map` in `cipaAgentService.ts`), mandatory PIAM verification via `CsIimePiamGovernanceAdapter`, CS-IIME plan generation & `evaluateAdoptBeforeCreatePlan()`, fail-closed Workflow handoff, and structured audit evidence.
2. **Project Factory Job (`apps/jobs/project-factory/index.ts` — proposed):** Single-execution Cloud Run Job (`project-factory` SA) reading immutable JSON input (`executionId`, `idempotencyKey`, `planHash`, `piamApprovalId`, `targetProjectId`, `organizationOrFolder`, `billingAccountId`), invoking `CsIimeGovernedProjectProvisioningWorkflow` with adopt-before-create project discovery, independent API/IAM verification, checkpoint persistence, and explicit reversible/irreversible compensation output.
3. **Infrastructure Deployer Job (`apps/jobs/infrastructure-deployer/index.ts` — proposed):** Single-execution Cloud Run Job (`infrastructure-deployer` SA) accepting an immutable approved `CsIimeExecutionPlan` + `planHash` + `piamApprovalId`, verifying plan digest & PIAM approval before delegating mutations exclusively to `GoogleCloudBuildSubmissionAdapter`, polling build completion, running independent readback verification, and emitting 4-way reconciliation evidence.
4. **Domain Manager Job (`apps/jobs/domain-manager/index.ts` — proposed):** Single-execution Cloud Run Job (`domain-manager` SA) enforcing DNS TXT ownership proof, explicit human + PIAM approval for externally visible DNS/TLS changes, scoped record upsert preserving unrelated zone records, managed certificate verification, and idempotent retry.

### 4.3 Cloud Workflows Prerequisite Assessment (Part E7 — `BLOCKED_PREREQUISITE`)
- **Inspection Result:** Zero `.workflows.yaml` / Cloud Workflows definition files exist in the repository (`deploy/workflows/` does not exist). `provisioning-orchestrator` SA is reserved in `deploy/provision-curriculum-gcp-foundation.sh`, and Cloud Workflows remains the authoritative orchestrator (Pub/Sub is `NOT_APPLICABLE`).
- **Required Workflow Contract (to be authored ONLY after the 4 component contracts above are approved):**
  1. Validate caller identity (`provisioning-agent-runtime` / `backend-runtime`) and non-empty `idempotencyKey` (prevent duplicate provisioning runs).
  2. Call CS-IIME / PIAM verification endpoint fail-closed to confirm active, unconsumed approval bound to exact `planHash` and `targetProjectId`.
  3. Halt immediately (`BLOCKED_PREREQUISITE`) if any target Job image digest or prerequisite secret is missing.
  4. Execute `curriculum-project-factory` -> poll Job execution completion (`conditions.Completed == True`) -> checkpoint state -> execute `curriculum-infrastructure-deployer` -> poll completion -> execute `curriculum-domain-manager` -> poll completion.
  5. On failure at any stage, record durable failure evidence, trigger non-destructive CS-IIME reconciliation, and escalate irreversible states for human containment rather than bypassing PIAM/CS-IIME.
- Zero Workflows definitions were created prematurely or submitted to GCP.
