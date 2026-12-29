# Architecture Specification: `school-instance-payment-provisioning`

**Platform:** Curriculum Server / Curriculum Flow  
**GCP Project:** `curious-subject-477114-e4` (Project Number `797788066041`)  
**Region:** `europe-west1`  
**Service Type:** Internal-only Google Cloud Run Service (Node.js 22)  
**Artifact Registry:** `europe-west1-docker.pkg.dev/curious-subject-477114-e4/curriculum-registry/school-instance-payment-provisioning`  
**Deployment Authority:** Google Cloud Build (`deploy/cloud-build/deploy-school-instance-payment-provisioning.cloudbuild.yaml`)

---

## 1. Purpose & Architectural Motivation

`school-instance-payment-provisioning` is the dedicated control-plane Cloud Run service responsible for creating, configuring, updating, suspending, resuming, and deprovisioning school-specific `school-payment-provider-runtime` Cloud Run Jobs.

Extracting this lifecycle responsibility out of the general school-instance factory enforces clean separation of duties, tighter IAM boundaries, independent scaling, and auditable durable provisioning state without coupling payment-runtime job lifecycle operations to general school workspace provisioning.

---

## 2. Five-Workload Payment Architecture Separation

The repository and GCP deployment topology preserve five strictly separate payment-related workloads:

| # | Workload | GCP Resource / Identity | Sole Responsibility | Explicit Non-Responsibilities |
| :- | :--- | :--- | :--- | :--- |
| 1 | **School Instance Payment Provisioning** (`school-instance-payment-provisioning`) | Cloud Run Service · Runtime SA: `school-payment-provisioner@...` · Deployer SA: `school-payment-deployer@...` | Creates, configures, updates, suspends, resumes, and deprovisions per-school payment runtime Cloud Run Jobs; maintains durable job registry in `school_finance.*` | **Not** a payment processor; **never** stores/accesses raw PSP credentials; **never** replaces the central provisioner; **never** touches `billing.*` |
| 2 | **School Payment Provider Runtime Job** (`school-pay-rt-<school-slug>`) | Per-school Cloud Run Job · One dedicated SA per school instance | Executes payment-provider operations (`verify_transaction`, `sync_payment_status`, `retry_failed_payment`, `verify_settlement`, `reconcile_transactions`, `provider_health_check`) for its authorized school | **Never** shares an SA across schools; **never** accesses PSP secrets directly in Secret Manager (uses SCME assertions only) |
| 3 | **Curriculum Payment Provider Provisioner** (`curriculum-payment-provider-provisioner`) | Existing central Cloud Run Job · SA: `payment-prov-job-runtime@...` | Existing central control-plane payment-provider provisioning workload | Remains completely separate; its signing key (`PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY`) is strictly prohibited in `school-instance-payment-provisioning` |
| 4 | **Curriculum Billing Payments** (`curriculum-billing-payments`) | Existing Cloud Run Service · SA: `billing-payments-runtime@...` | Platform-level payments schools make to Curriculum Server for subscriptions, invoices, and platform charges (`billing.*`) | Never repurposed for school-instance student/parent fee processing or school job provisioning |
| 5 | **SCME** (`curriculum-scme`) | Internal Cloud Run Service · SA: `scme-runtime@...` | Authoritative credential governance plane: ownership metadata, 10-factor access policy evaluation, Google Secret Manager brokering, rotation, revocation, and audit trail | Not the Cloud Run Job orchestrator; sole holder of Google Secret Manager permissions on `curriculum-payment-*` PSP secrets |

---

## 3. Cloud Run Service Specification

| Parameter | Configured Value |
| :--- | :--- |
| **Service Name** | `school-instance-payment-provisioning` |
| **Region** | `europe-west1` |
| **Ingress** | `internal` (`run.googleapis.com/ingress: internal`) |
| **Authentication** | IAM-authenticated invocation (`--no-allow-unauthenticated`) + verified Google OIDC Bearer token + strict caller SA allowlist |
| **Runtime** | Node.js 22 (`node:22-alpine`, non-root `USER node`) |
| **CPU** | `1` vCPU (`1000m`) |
| **Memory** | `1 GiB` (`1024Mi`) |
| **Minimum Instances** | `0` |
| **Maximum Instances** | `5` |
| **Concurrency** | `10` |
| **Request Timeout** | `300` seconds |
| **Execution Model** | Durable asynchronous provisioning |
| **State Persistence** | Existing shared control-plane PostgreSQL (`school_finance.payment_runtime_provisioning` & `school_finance.payment_runtime_audit_events`, Migration 109, FORCE RLS) |
| **Image Registry** | `europe-west1-docker.pkg.dev/curious-subject-477114-e4/curriculum-registry` (immutable `@sha256:` digests only) |
| **Deployment Authority** | Google Cloud Build |

---

## 4. Identity & Least-Privilege IAM Model

Two dedicated GCP service accounts have been established for this service (registered in `server/security/identityAndWifGovernance.ts`):

1. **Runtime Identity:** `school-payment-provisioner@curious-subject-477114-e4.iam.gserviceaccount.com`
   - Attached exclusively as `serviceAccountName` on `school-instance-payment-provisioning`.
   - Groundwork bound in GCP: dedicated logging/monitoring runtime permissions.
   - Required operational permissions for live orchestration: scoped Cloud Run Job lifecycle management for per-school `school-pay-rt-*` jobs, scoped `roles/iam.serviceAccountUser` on per-school runtime SAs only, and least-privilege access to its own PostgreSQL connection secret (`curriculum-school-payment-provisioning-db-url`).
   - Strictly forbidden from holding Secret Manager permissions on school PSP secrets (`curriculum-payment-*`), central `PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY`, or being attached to any per-school runtime Job.

2. **Deployment Identity:** `school-payment-deployer@curious-subject-477114-e4.iam.gserviceaccount.com`
   - Executed by Google Cloud Build (`deploy/cloud-build/deploy-school-instance-payment-provisioning.cloudbuild.yaml`).
   - Groundwork bound in GCP:
     - `roles/artifactregistry.writer`
     - `roles/run.developer`
     - `roles/serviceusage.serviceUsageConsumer`
     - `roles/iam.serviceAccountUser` on `school-payment-provisioner@curious-subject-477114-e4.iam.gserviceaccount.com`
   - Zero static keys; never attached as a Cloud Run runtime service account.

3. **Authorized Callers (Service-to-Service OIDC Allowlist):**
   - `backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com`
   - `provisioning-agent-runtime@curious-subject-477114-e4.iam.gserviceaccount.com`
   - Frontends (`cs-frontend-runtime`, `cf-frontend-runtime`), deployer accounts, per-school runtime jobs, and `vertex-express` are explicitly rejected (`403 CALLER_SERVICE_ACCOUNT_FORBIDDEN`).

---

## 5. Provisioning Contract & API Surface

Canonical TypeScript types live in `packages/shared-types/src/schoolPaymentProvisioning.ts`.

### Endpoints (Base Path: `/api/v1/school-payment-provisioning`)

- `GET /healthz` / `GET /health` — Cloud Run liveness probe (non-sensitive status only).
- `GET /readyz` — Cloud Run readiness probe (fails closed `503` if boundary, OIDC auth config, PostgreSQL registry, or Cloud Run orchestrator is unavailable).
- `GET /api/v1/school-payment-provisioning/boundary` — Returns the explicit 5-workload boundary declaration and canonical identities.
- `POST /api/v1/school-payment-provisioning/jobs` — Validates `ProvisionSchoolPaymentRuntimeJobContract`, enforces idempotency & 1:1 dedicated SA exclusivity, creates/updates the school's Cloud Run Job (`school-pay-rt-<school-slug>`), coordinates SCME lifecycle state, persists durable state, and appends an audit event.
- `GET /api/v1/school-payment-provisioning/jobs?tenantId=<uuid>&schoolId=<uuid>` — Lists tenant-scoped payment runtime jobs.
- `GET /api/v1/school-payment-provisioning/jobs/:schoolInstanceId?tenantId=<uuid>&providerEnvironment=sandbox|live` — Fetches a single school runtime job record.
- `PATCH /api/v1/school-payment-provisioning/jobs/:schoolInstanceId` — Updates pinned `@sha256:` image digest, allowed providers/operations, or bounded compute limits.
- `POST /api/v1/school-payment-provisioning/jobs/:schoolInstanceId/suspend` — Scales job `taskCount=0`, sets `lifecycle-state=suspended`, persists `suspended` state, and propagates suspension to SCME.
- `POST /api/v1/school-payment-provisioning/jobs/:schoolInstanceId/resume` — Restores a suspended job to `active` and re-enables SCME feature state.
- `POST /api/v1/school-payment-provisioning/jobs/:schoolInstanceId/deprovision` — Deletes the per-school Cloud Run Job, transitions durable state to `deprovisioned`, and propagates permanent deprovisioning to SCME.
- `GET /api/v1/school-payment-provisioning/jobs/:schoolInstanceId/audit?tenantId=<uuid>` — Reads the immutable operational audit trail for the school instance.

### Security Controls on Contract Validation

1. **Zero Secret Smuggling:** Recursive payload inspection rejects any request containing credential or Secret Manager fields (`secretKey`, `apiKey`, `webhookSecret`, `credentialMaterial`, `secretResourceName`, `PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY`, etc.) with `400 SECRET_PAYLOAD_FORBIDDEN`.
2. **Immutable Digest Pinning:** `runtimeImageDigest` must match `*-docker.pkg.dev/<project>/<repo>/school-payment-provider-runtime@sha256:<64-hex>`. Mutable tags (`:latest`) are rejected.
3. **Strict Per-School Job Naming:** The Cloud Run Jobs v2 orchestrator enforces `^school-pay-rt-[a-z0-9][a-z0-9-]{1,48}$`, preventing this service from ever mutating central platform jobs or services.
4. **Dedicated SA Exclusivity:** Both `assertDedicatedSchoolRuntimeServiceAccount()` and registry-level SA lookup guarantee that no shared/central SA (including `school-payment-provisioner` or `school-payment-deployer`) and no other school's SA can be assigned to a school's runtime Job.
5. **Honest Provider Catalog Enforcement:** Only providers with verified runtime adapters (`paystack`, `flutterwave`, `opay`, `interswitch`, `bank_transfer`) are accepted; unimplemented providers (`monnify`, `remita`, `stripe`, `paypal`) fail closed with `422 UNIMPLEMENTED_PROVIDER`.

---

## 6. Durable State Persistence

The durable registry (`server/schoolPaymentProvisioning/schoolPaymentJobRegistry.ts`) uses parameterized PostgreSQL queries against the existing shared control-plane PostgreSQL database (`school_finance` schema, Migration 109):

- `school_finance.payment_runtime_provisioning` — Stores per-school job specifications, lifecycle status, dedicated SA email, SCME ownership/policy/binding refs, idempotency key, and separate financial approval state with `ENABLE + FORCE ROW LEVEL SECURITY` and immutable `tenant_id` triggers.
- `school_finance.payment_runtime_audit_events` — Append-only operational audit trail protected by a `BEFORE UPDATE OR DELETE` immutability trigger (`logical_workload = 'school-instance-payment-provisioning'`).

---

## 7. Repository Artifacts Index

| Artifact | Repository Path |
| :--- | :--- |
| Runtime Application | `apps/school-instance-payment-provisioning/server.ts` |
| Production Dockerfile | `apps/school-instance-payment-provisioning/Dockerfile` |
| Cloud Run Service Manifest | `deploy/cloud-run/school-instance-payment-provisioning-service.yaml` |
| Cloud Build Deployment Pipeline | `deploy/cloud-build/deploy-school-instance-payment-provisioning.cloudbuild.yaml` |
| Runtime & Deployer Identity Registration | `server/security/identityAndWifGovernance.ts` |
| Provisioning Contract & Types | `packages/shared-types/src/schoolPaymentProvisioning.ts` |
| Durable Registry & Orchestration Service | `server/schoolPaymentProvisioning/` |
| Automated Verification Suite | `server/schoolPaymentProvisioning/schoolInstancePaymentProvisioning.test.ts` |
| Architecture Specification | `docs/architecture/SCHOOL_INSTANCE_PAYMENT_PROVISIONING_SERVICE.md` |
