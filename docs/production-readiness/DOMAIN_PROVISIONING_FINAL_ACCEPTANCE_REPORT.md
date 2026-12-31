# Curriculum Server — End-to-End Domain Provisioning Final Acceptance Report

**Audit Role:** Independent Principal Production-Readiness Auditor & Test Engineer  
**Repository:** `beresdowds-afk/CurriculumServer-` (`main` branch workspace)  
**Assessment Date:** 2026-12-31  
**External / Live Production Mutations Performed:** **ZERO** (strictly offline/mocked automated tests and static repository verification only)

---

## 1. Executive Verdict

### Verdict: **`NOT_PRODUCTION_READY`**

*(Allowed verdicts: `PRODUCTION_READY_FOR_CONTROLLED_COMMISSIONING`, `CONDITIONALLY_READY`, `NOT_PRODUCTION_READY`.)*

### Rationale

While the core domain verification engine, registrar adapter security model, CS-TAME authoritative routing semantics, and multi-stage school provisioning recovery logic are well-architected and pass all mocked unit and end-to-end acceptance tests (**16/16** domain unit tests, **8/8** Scenario A–G end-to-end acceptance tests, **27/27** CS-TAME tests), the repository currently **fails multiple mandatory static governance, migration, packaging, and Cloud Build validation gates** and has **zero externally verified or live-commissioned production domain infrastructure**.

Specifically, controlled production commissioning is **BLOCKED** by six concrete repository defects uncovered and verified during this acceptance audit, alongside nine uncommissioned live production infrastructure dependencies:

1. **Migration Governance & Schema Integrity Failure (`B-01`):** `npm run test:migrations:static` **FAILS** (`exit 1`) because `src/db/migrations/110_tenant_safe_domain_lifecycle_hardening.sql` uses raw unverified session GUC predicates (`current_setting('app.control_plane_authorized', true) = 'true'`) in RLS policies instead of verified cryptographic context helpers (`production.is_verified_control_plane_context()`), AND migrations `110` and `111` are missing from `CANONICAL_MIGRATION_REGISTRY` (causing `fiveSuitesProvisioningAcceptance.test.ts` Scenario 46 to fail `111 !== 109`). In addition, Migration `089` and Migration `110` define incompatible `CHECK` constraints on `production.custom_domain_bindings.execution_state` (Migration `110`'s `ADD COLUMN IF NOT EXISTS` is a no-op on top of Migration `089`, so `PostgresDomainLifecycleRepository` writing `'verified'` / `'deleted'` will fail at runtime on live PostgreSQL), and `suspended_by` is typed `UUID` in Migration `089` while non-UUID actor IDs are passed by services.
2. **Broken Domain Manager Container Build Packaging (`B-02`):** `apps/jobs/domain-manager/index.ts` imports `verifyOrchestrationPayloadBinding` from `../../../server/csiime/jobOrchestrationContracts`, but `apps/jobs/domain-manager/Dockerfile` omits `COPY server/csiime/jobOrchestrationContracts.ts`. While `npm run build:job:domain-manager` succeeds locally on the host workspace, an isolated Docker build in Cloud Build will fail.
3. **Failing Cloud Build Pipeline Validation for All 3 Specialist Jobs (`B-03`):** `npm run validate:infra-jobs`, `apps/jobs/infraJobs.test.ts` (`[BUILD]`), and `server/csiime/remediationSecurityGovernance.test.ts` (`[REMEDIATION E]` & `[REMEDIATION F]`) **FAIL** because `deploy/cloud-build/build-curriculum-domain-manager.cloudbuild.yaml` (along with the infrastructure-deployer and project-factory pipelines) does not satisfy the repository's unconditional `$COMMIT_SHA` and `$BUILD_ID` capture validator. Furthermore, `deploy/cloud-run/job-domain-manager.yaml` remains an unpinned template (`@sha256:REPLACE_WITH_IMMUTABLE_DIGEST`) and does not mount GO54 credentials.
4. **Automated GO54 Subdomain & Custom-Domain Zone Impasse (`B-04`):** `createSchoolDomainProvisioningAdapter` (`server/domains/domainLifecycleService.ts:684`) passes `domainName: hostname` (e.g., `kings-academy.curriculumflow.com.ng` or `learn.royalcollege.edu.ng`) instead of the registered apex DNS zone (`curriculumflow.com.ng` or `royalcollege.edu.ng`) to `DnsExecutionService.executeDnsProvisioning`, causing GO54 API calls to hit `/domains/<subdomain>/dns` instead of `/domains/<apex-zone>/dns`. Simultaneously, `DnsExecutionService` validates `input.domainName` with `allowCanonicalPlatformDomain: false`, blocking `curriculumflow.com.ng` as the parent zone for automated platform-managed school subdomain writes.
5. **Cloud Workflows Orchestrator Defects (`B-05`):** `deploy/workflows/school-provisioning-orchestrator.yaml` triggers `googleapis.run.v1.namespaces.jobs.run` without polling execution completion before recording `status: "COMPLETED"`, uses a mismatched workflow service account (`school-provisioning-workflow@...` vs `provisioning-orchestrator@...` in foundation docs), and has never been deployed or executed live.
6. **Domain Manager Job Dedicated Placement & Routing Gap (`B-06`):** `apps/jobs/domain-manager/index.ts` defaults newly seeded records to `deploymentModel: 'shared_multitenant'` / `targetServiceName: 'curriculum-flow'` and does not register verified routes in `control_plane.cs_iime_tenant_workload_routes` during `execute_dns_provisioning` / `verify_domain`.

**Path to `CONDITIONALLY_READY`:** Remediate defects `B-01` through `B-06`, achieve 100% pass across `npm run test:migrations:static`, `npm run validate:infra-jobs`, `server/csiime/*.test.ts`, `server/provisioning/*.test.ts`, and `apps/jobs/infraJobs.test.ts`, and pass ephemeral PostgreSQL 17 migration + isolated Docker build verification. Thereafter, execute the live commissioning gates in Section 13.

---

## 2. Actual Commit SHA

- **Evaluated Commit SHA:** **`UNAVAILABLE_IN_SANDBOX_NO_GIT_METADATA`**
- **Verification Evidence:** Executing `git rev-parse HEAD` in `/app/applet` returned `fatal: not a git repository (or any of the parent directories): .git`. This matches `docs/production-readiness/production-readiness-gate-result.json` (`"evaluatedCommitSha": null`).
- **Audit Integrity Note:** No commit SHA has been fabricated. Before any live Cloud Build deployment or production commissioning gate is executed, the operator MUST record the exact 40-character Git commit SHA from `beresdowds-afk/CurriculumServer-` (`main`) and pin it across Cloud Build provenance and immutable Artifact Registry image digests.

---

## 3. Architecture Verified (Including Ingress Architecture Reconciliation)

### 3.1 End-to-End Provisioning Chain — Four-Tier Evidence Classification

Every link in the required provisioning chain is classified strictly into four separate evidentiary tiers:
- **Implemented in Code** (static source/manifest present in repository)
- **Tested with Mocks** (automated offline tests executed in this audit)
- **Externally Verified** (verified against live external APIs, public DNS, real CA TLS, or live GCP/PostgreSQL)
- **Actually Commissioned** (deployed and active in production)

| # | Lifecycle Stage | Primary Repository Authority | Implemented in Code | Tested with Mocks | Externally Verified | Actually Commissioned | Audit Notes |
|---|---|---|---|---|---|---|---|
| 1 | School registration | `server/schoolProvisioning.ts`, `server/features/provisioningOrchestrator.ts` | Yes | Yes | No | No | Validation, slug policy, scrypt password hashing, high-entropy invitation tokens verified |
| 2 | Commercial eligibility | `server/commercial/*`, `FeatureProvisioningOrchestrator` | Yes | Yes | No | No | Fail-closed settlement & zero-payment governance verified with mocks |
| 3 | Tenant & school identity | `server/provisioning/schoolProvisioningLifecycle.ts` | Yes | Yes | No | No | Immutable `tenantId`, `schoolId`, `applicationInstanceId` preserved across retries |
| 4 | Application instance | `server/features/provisioningOrchestrator.ts` | Yes | Yes | No | No | Bound to tenant/school/deployment architecture |
| 5 | PIAM authorisation | `server/piamVerificationAdapter.ts`, `server/csiime/internalProvisioningOrchestrationRoutes.ts` | Yes | Yes | No | No | Fail-closed rejection halts provisioning before DB/deploy/domain stages (Scenario F.13) |
| 6 | CS-IIME placement | `server/csiime/capacityAndPlacementEngine.ts` | Yes | Yes | No | No | Shared vs dedicated placement & `curriculum-server` isolation verified (Scenarios A, E, F.14) |
| 7 | Authorised runtime deployment | `deploy/cloud-build/*.cloudbuild.yaml`, `FeatureProvisioningOrchestrator` | Partial (`B-03`) | Yes (mocked) | No | No | Sole Cloud Build authority passes; 3 specialist job pipelines fail `$COMMIT_SHA`/`$BUILD_ID` validator |
| 8 | Domain allocation | `server/domains/domainVerificationService.ts`, `server/domains/customDomainService.ts` | Yes | Yes | No | No | Reserved subdomain guard, IDN punycode, canonical domain protection verified |
| 9 | Registrar / DNS execution | `server/domains/registrarAdapters.ts`, `server/domains/dnsExecutionService.ts` | Partial (`B-04`) | Yes (mocked) | No | No | GO54 UTC-hour HMAC & Go45 fail-closed 501 verified; apex-zone bug `B-04` found in school adapter |
| 10 | Ownership verification | `server/domains/domainVerificationService.ts` | Yes | Yes | No | No | TXT token validation fail-closed; never trusts caller booleans |
| 11 | Ingress destination verification | `server/domains/domainVerificationService.ts`, `NodeDnsTlsVerifier` | Yes | Yes | No | No | Strict CNAME / `APPROVED_INGRESS_IPS` matching; rejects bare unapproved A/AAAA & unsafe IPs |
| 12 | TLS verification | `TrustedDomainVerificationService`, `DomainLifecycleService` | Yes | Yes | No | No | Chain trust, SAN match, expiry, revocation, and renewal trigger verified with probes |
| 13 | CS-TAME route registration | `server/cstame/applicationRouter.ts`, `server/cstame/repository.ts` | Yes | Yes | No | No | 4 canonical hosts preserved; 404 vs 503 DB outage vs 500 misconfig strictly separated |
| 14 | HTTPS health & app identity | `TrustedDomainVerificationService` (`/healthz`, `expectedAppIdentity`) | Yes | Yes | No | No | Redirect blocking (SSRF) and `curriculum_flow` identity check verified |
| 15 | School activation | `FeatureProvisioningOrchestrator.completeAdministratorActivationAndCommission` | Yes | Yes | No | No | Blocked until domain/TLS/health/route verified and admin invitation activated |
| 16 | Durable persistence & RLS | `src/db/migrations/048,059,060,062,089,110,111`, `PostgresDomainLifecycleRepository` | **Blocked (`B-01`)** | Partial | No | No | Static migration validator FAILS on Migration `110` RLS & unregistered `110`/`111`; 089/110 CHECK conflict |

---

### 3.2 Ingress Architecture Reconciliation

#### Conflict Identified in Repository
Two ingress designs coexist across repository documentation, Cloud Build pipelines, verification scripts, and application defaults:

1. **Implemented Reality (Active Live Production Ingress for Canonical Domains):**
   - `deploy/cloud-build/deploy-curriculum-server.cloudbuild.yaml` (lines 337, 520), `deploy/cloud-build/deploy-curriculum-flow.cloudbuild.yaml` (lines 337, 520), `scripts/verify-gcp-domain-separation.sh` (line 50), `docs/production-readiness/LIVE_GCP_OPERATOR_HANDOVER.md` (line 48), and `deploy/CLOUD_RUN_HOSTING_ARCHITECTURE.md` all target **Cloud Run Domain Mappings** (`gcloud beta run domain-mappings`) for the four canonical domains:
     - `curriculumserver.com.ng` → `curriculum-server`
     - `www.curriculumserver.com.ng` → `curriculum-server`
     - `curriculumflow.com.ng` → `curriculum-flow`
     - `www.curriculumflow.com.ng` → `curriculum-flow`
   - `server/domains/domainVerificationService.ts` (line 786) defaults `EXPECTED_INGRESS_CNAME_TARGETS` to `'ghs.googlehosted.com,curriculumflow.com.ng'`, reflecting Cloud Run Domain Mapping's `ghs.googlehosted.com` target.
   - **Zero** Terraform, gcloud, or Cloud Build scripts in `deploy/` or `scripts/` currently provision a Global External Application Load Balancer, Serverless NEGs, URL maps, Cloud Armor policies, or Google Cloud Certificate Manager resources.

2. **Documented Scalable Target Architecture:**
   - `docs/architecture/GLOBAL_LOAD_BALANCER_AND_ROUTING.md` and `docs/infrastructure/DOMAIN_PROVISIONING_PRODUCTION_ARCHITECTURE.md` designate **Global External Application Load Balancer (HTTPS) + Regional Serverless NEGs + Google Cloud Certificate Manager + Cloud Armor** as the authoritative production ingress architecture for multi-school domains (`*.curriculumflow.com.ng` and customer-owned domains) and dedicated school Cloud Run services.
   - Cloud Run Domain Mappings cannot serve as the scalable multi-tenant school ingress authority because they remain `gcloud beta`, do not support wildcard certificate/routing across arbitrary school subdomains and dedicated services cleanly, do not integrate Cloud Armor WAF/DDoS protection, and enforce per-service domain mapping limits.

#### Reconciled Design Authority
- **Current Production Authority (4 Canonical Platform Domains ONLY — Untouched):** Retain existing **Cloud Run Domain Mappings** for `curriculumserver.com.ng`, `www.curriculumserver.com.ng`, `curriculumflow.com.ng`, and `www.curriculumflow.com.ng` with **zero live cutover** until an approved migration window occurs.
- **Authoritative Production Target (All School Subdomains, Customer-Owned Domains, and Dedicated School Workloads):** **Global External Application Load Balancer (HTTPS) + Serverless NEGs + Google Cloud Certificate Manager + Cloud Armor**.
- **Required Configuration Alignment Before Commissioning:** Once the Global External ALB static IPv4/IPv6 addresses and Certificate Manager DNS authorization CNAME targets are provisioned, update `APPROVED_INGRESS_IPS` and `EXPECTED_INGRESS_CNAME_TARGETS` explicitly in Cloud Run service/job configuration rather than relying on the legacy `ghs.googlehosted.com` fallback.

#### Separate Approval-Gated Ingress Migration Plan *(NOT Executed in This Audit)*
- **Phase 0 — Read-Only Inventory & Static Resource Reservation (PIAM + Infra Approval Required):** Export live `gcloud beta run domain-mappings` inventory; reserve global static IPv4/IPv6 addresses; create Certificate Manager DNS authorizations (`*.curriculumflow.com.ng` and canary test domain).
- **Phase 1 — Shadow ALB & Serverless NEGs (Zero Traffic Impact):** Provision Regional Serverless NEGs for `curriculum-server`, `curriculum-flow`, and dedicated school Cloud Run service pattern; attach Cloud Armor baseline WAF policy; configure host-based URL map routing canonical server hosts exclusively to `curriculum-server` NEG and `*.curriculumflow.com.ng` / verified school hosts exclusively to `curriculum-flow` (or dedicated school) NEGs; validate via direct IP + `Host` header smoke tests.
- **Phase 2 — Canary School Domain Commissioning on ALB:** Configure `APPROVED_INGRESS_IPS` with the reserved ALB IP; commission one disposable canary subdomain (`canary-accept.curriculumflow.com.ng`) and one canary external domain through the ALB; verify public DNS, CA-issued TLS, CS-TAME routing, and `/healthz` identity.
- **Phase 3 — Optional Canonical 4-Domain Cutover (Separate Change Window & Rollback Plan):** Lower DNS TTL on the 4 canonical domains to 300s; verify Certificate Manager active certs for all 4 hosts; switch apex A/AAAA and `www` CNAME to the ALB static IP; keep existing Cloud Run Domain Mappings intact for 72h soak so rollback is a single DNS revert.

---

## 4. Files Changed in Earlier Phases & This Acceptance Phase

### Earlier Domain Provisioning & Governance Phases (Audited in Workspace)
- **Domain Verification, Registrar, DNS & Lifecycle:**
  - `server/domains/domainVerificationService.ts`
  - `server/domains/registrarAdapters.ts`
  - `server/domains/dnsExecutionService.ts`
  - `server/domains/domainLifecycleService.ts`
  - `server/domains/domainLifecycleRepository.ts`
  - `server/domains/customDomainService.ts`
  - `server/domains/customDomain.test.ts`
  - `server/domains/domainProvisioningRemediation.test.ts`
- **Authoritative Routing (CS-TAME) & Placement (CS-IIME):**
  - `server/cstame/applicationRouter.ts`
  - `server/cstame/repository.ts`
  - `server/csiime/capacityAndPlacementEngine.ts`
  - `server/csiime/internalProvisioningOrchestrationRoutes.ts`
  - `server/csiime/jobOrchestrationContracts.ts`
- **School Provisioning Orchestration:**
  - `server/provisioning/schoolProvisioningLifecycle.ts`
  - `server/features/provisioningOrchestrator.ts` (Stage 4b domain provisioning + commissioning gate)
- **Specialist Job, Workflows, Cloud Build & Migrations:**
  - `apps/jobs/domain-manager/index.ts`
  - `apps/jobs/domain-manager/Dockerfile`
  - `deploy/cloud-run/job-domain-manager.yaml`
  - `deploy/cloud-build/build-curriculum-domain-manager.cloudbuild.yaml`
  - `deploy/workflows/school-provisioning-orchestrator.yaml`
  - `src/db/migrations/048_custom_domains_and_white_label.sql`
  - `src/db/migrations/059_csiime_capacity_placement_and_routing.sql`
  - `src/db/migrations/060_cstame_traffic_routing_and_rate_limits.sql`
  - `src/db/migrations/062_school_provisioning_lifecycle_and_checkpoints.sql`
  - `src/db/migrations/089_domain_provisioning_reconciliation.sql`
  - `src/db/migrations/110_tenant_safe_domain_lifecycle_hardening.sql`
  - `src/db/migrations/111_csiime_cloud_build_dispatch_metadata_and_atomic_transitions.sql`
- **Architecture & Readiness Docs Audited:**
  - `docs/infrastructure/DOMAIN_PROVISIONING_PRODUCTION_ARCHITECTURE.md`
  - `docs/architecture/DOMAIN_REGISTRAR_ADAPTERS.md`
  - `docs/architecture/GLOBAL_LOAD_BALANCER_AND_ROUTING.md`
  - `deploy/CLOUD_RUN_HOSTING_ARCHITECTURE.md`
  - `docs/production-readiness/UNRESOLVED_ARCHITECTURE_DECISIONS.md`
  - `docs/infrastructure/END_TO_END_SCHOOL_PROVISIONING_ARCHITECTURE.md`
  - `docs/stage-4/PROVISIONING_COMPONENT_ACCEPTANCE.md`
  - `docs/production-readiness/PRODUCTION_DEPLOYMENT_SEQUENCE.md`
  - `docs/infrastructure/PRODUCTION_SECRETS_AND_CREDENTIALS_REGISTER.md`
  - `docs/production-readiness/production-readiness-gate-result.json`
  - `docs/production-readiness/LIVE_GCP_OPERATOR_HANDOVER.md`
  - `docs/production-readiness/PRODUCTION_ROLLBACK_AND_RECOVERY_RUNBOOK.md`

### Added in This Acceptance Phase (Zero Production Code Rewrites)
- `server/domains/domainProvisioningEndToEndAcceptance.test.ts` — Automated Scenario A–G end-to-end acceptance test suite (mocked, zero live external calls).
- `docs/production-readiness/DOMAIN_PROVISIONING_FINAL_ACCEPTANCE_REPORT.md` — This final acceptance report.

---

## 5. Test Execution Evidence

All tests below were executed verbatim in the workspace without modifying historical migrations or skipping failing checks. No failed or skipped test was converted into a pass.

### 5.1 Required Test Suite Results

| Category | Exact Command Executed | Total | Passed | Failed | Skipped | Cancelled | Exit Code | Verdict |
|---|---|---:|---:|---:|---:|---:|---:|---|
| 1. Domain-specific unit tests | `npx tsx --test server/domains/customDomain.test.ts server/domains/domainProvisioningRemediation.test.ts src/services/domainRouter.test.ts` | 16 | 16 | 0 | 0 | 0 | 0 | **PASS** (Mocked) |
| 2. Domain provisioning E2E acceptance (Scenarios A–G) | `npx tsx --test server/domains/domainProvisioningEndToEndAcceptance.test.ts` | 8 | 8 | 0 | 0 | 0 | 0 | **PASS** (Mocked) |
| 3. CS-TAME routing tests | `npx tsx --test server/cstame/*.test.ts` | 27 | 27 | 0 | 0 | 0 | 0 | **PASS** (Mocked) |
| 4. CS-IIME verification tests | `npx tsx --test server/csiime/*.test.ts` | 109 | 107 | **2** | 0 | 0 | **1** | **FAIL** |
| 5. School provisioning lifecycle tests | `npx tsx --test server/provisioning/*.test.ts server/schoolProvisioning.test.ts` | 103 | 102 | **1** | 0 | 0 | **1** | **FAIL** |
| 6. Database migration static validation | `npm run test:migrations:static` | N/A | 0 | **2** | 0 | 0 | **1** | **FAIL** |
| 6b. Live PostgreSQL migration acceptance | `npm run test:postgres` / `npm run test:postgres:acceptance` | — | — | — | — | — | N/A | **NOT VERIFIED** (No live PG in sandbox) |
| 7. Full affected regression suites | `npx tsx --test apps/jobs/infraJobs.test.ts server/verification/cloudBuildPrivilegedExecution.test.ts server/commercial/endToEndCommercialBillingAndProvisioning.test.ts server/cipaProvisioningAgentServer.test.ts` | 42 | 41 | **1** | 0 | 0 | **1** | **FAIL** |
| Governance: Infra Jobs Validator | `npm run validate:infra-jobs` | 3 jobs | 0 | **3** | 0 | 0 | **1** | **FAIL** |
| Governance: CI/CD Authority Check | `npm run verify:cicd-authority` | 14 inv. | 14 | 0 | 0 | 0 | 0 | **PASS** |
| Local Job Bundle Build | `npm run build:job:domain-manager` | 1 | 1 | 0 | 0 | 0 | 0 | **PASS** (Host only; Dockerfile missing file) |

### 5.2 Verbatim Failure Diagnostics

1. **`server/csiime/*.test.ts` (2 failures) & `apps/jobs/infraJobs.test.ts` (1 failure) & `npm run validate:infra-jobs`:**
   - Failed tests: `[REMEDIATION E]` and `[REMEDIATION F]` in `server/csiime/remediationSecurityGovernance.test.ts`; `[BUILD] All 3 Cloud Build pipelines use valid Bash -c + set -euo pipefail, 40-char SHA, and pass repository validator` in `apps/jobs/infraJobs.test.ts`.
   - Verbatim error:
     `curriculum-domain-manager: Cloud Build must capture authoritative $COMMIT_SHA and $BUILD_ID unconditionally.; curriculum-infrastructure-deployer: Cloud Build must capture authoritative $COMMIT_SHA and $BUILD_ID unconditionally.; curriculum-project-factory: Cloud Build must capture authoritative $COMMIT_SHA and $BUILD_ID unconditionally.`
   - Additionally, `npm run validate:infra-jobs` reports `deploymentReady: false` and `isPlaceholderDigest: true` (`@sha256:REPLACE_WITH_IMMUTABLE_DIGEST`) on all 3 Cloud Run Job manifests.

2. **`server/provisioning/fiveSuitesProvisioningAcceptance.test.ts` (1 failure):**
   - Failed test: `Scenario 46: Historical migrations 001–090 plus additive 091–109 are 100% present on disk and registered with zero gaps`
   - Verbatim error: `AssertionError: Expected values to be strictly equal: 111 !== 109` (migrations `110` and `111` exist on disk but are absent from `CANONICAL_MIGRATION_REGISTRY`).

3. **`npm run test:migrations:static` (2 errors):**
   - `Static migration validation failed: 110_tenant_safe_domain_lifecycle_hardening.sql uses raw unverified session GUC predicates in RLS policies instead of verified authorization helpers`
   - `Static migration validation failed: Unregistered disk migration not in CANONICAL_MIGRATION_REGISTRY: 110_tenant_safe_domain_lifecycle_hardening.sql`

### 5.3 Scenarios A–G Coverage Matrix (`server/domains/domainProvisioningEndToEndAcceptance.test.ts`)

| Scenario | Description | Mocked Automated Test Result | Caveats / Discovered Defects |
|---|---|---|---|
| **Scenario A** | Platform-managed school subdomain (`kings-academy.curriculumflow.com.ng`) full registration → PIAM → CS-IIME → deployment → GO54 DNS → TLS → CS-TAME → HTTPS health → operational | **PASS** (Mocked) | Uncovered **Defect `B-04`**: `DnsExecutionService` blocks `curriculumflow.com.ng` apex zone (`allowCanonicalPlatformDomain: false`) and `createSchoolDomainProvisioningAdapter` passes full subdomain instead of apex zone; Scenario A validated GO54 parent-zone upsert directly plus full orchestrator verification/activation chain |
| **Scenario B** | Customer-owned domain (`portal.stmarks.edu.ng` via `external_dns` manual TXT/CNAME & `learn.royalcollege.edu.ng` via mocked `go54`) | **PASS** (Mocked) | External DNS manual flow works end-to-end; GO54 automated custom-domain flow confirmed **Defect `B-04`** when routed through `createSchoolDomainProvisioningAdapter` |
| **Scenario C** | GO54 provider (mocked): UTC-hour HMAC-SHA256 auth, availability, DNS writes, readback, MX/SPF preservation, idempotent retry, 401/403/429/503/network error classification | **PASS** (Mocked) | Live GO54 sandbox & production credentials **NOT VERIFIED** |
| **Scenario D** | Go45 fail-closed (`PROVIDER_API_UNVERIFIED`, HTTP 501 across all 6 adapter operations, `DnsExecutionService` non-execution fallback, capability matrix) | **PASS** (Mocked) | Never fabricates success |
| **Scenario E** | Dedicated school deployment (`curriculum-flow-sovereign-01`) isolated from shared `curriculum-flow` and `curriculum-server`; `PostgresCsTameRepository` returns `500 INVALID_ROUTING_CONFIGURATION` if dedicated route points to `curriculum-flow` | **PASS** (Mocked) | Confirmed Domain Manager job itself still defaults seeded records to `shared_multitenant` / `curriculum-flow` (**Defect `B-06`**) |
| **Scenario F** | All 14 security failure scenarios (see Section 6) | **PASS** (Mocked) | All 14 cases fail closed cleanly in mocked tests; live DB Migration 110 RLS defect **`B-01`** remains blocking |
| **Scenario G** | Multi-stage failure recovery (DB timeout → idempotent replay → Cloud Build failure → domain manual DNS wait → retry recovery → `operational`) | **PASS** (Mocked) | Verified zero re-execution of completed DB, migration, storage, and deployment checkpoints |

---

## 6. Security Acceptance

All 14 mandatory security failure cases from Scenario F were executed and verified in `server/domains/domainProvisioningEndToEndAcceptance.test.ts` (mocked probes/stores):

| # | Security Failure Case | Verified Enforcement & Error Code | Status (Mocked) |
|---|---|---|---|
| F.1 | Unverified ownership | `TrustedDomainVerificationService` rejects wrong/missing TXT (`DNS_TXT_OWNERSHIP_MISMATCH`, `eligibleForActivation: false`) | PASS (Mocked) |
| F.2 | Incorrect DNS destination | Wrong CNAME + unapproved public IP (`93.184.216.34`) rejected (`DNS_DESTINATION_MISMATCH`); bare A/AAAA never accepted without allowlist | PASS (Mocked) |
| F.3 | Unsafe IP address | `classifyIpAddressSafety` blocks `127.0.0.1`, `10.0.0.15`, `172.16.0.5`, `192.168.1.1`, `169.254.169.254`, `::1`, `::ffff:169.254.169.254` | PASS (Mocked) |
| F.4 | SSRF attempt | Metadata IP `169.254.169.254` halts before TLS probe (`SSRF_FORBIDDEN_IP_DETECTED`); HTTP 302 redirect to metadata blocked (`HTTPS_HEALTH_REDIRECT_BLOCKED`) | PASS (Mocked) |
| F.5 | DNS rebinding | Single verified public IP (`34.117.59.81`) is pinned directly into `probeTls` and `probeHttpsHealth` (`connectIp`), preventing second-lookup rebind; dual public+private answers blocked before socket connection | PASS (Mocked) |
| F.6 | Untrusted TLS certificate | Self-signed / untrusted chain rejected (`TLS_UNTRUSTED_CHAIN`) | PASS (Mocked) |
| F.7 | Expired certificate | Past-expiry cert rejected (`TLS_CERTIFICATE_EXPIRED`) | PASS (Mocked) |
| F.8 | Hostname mismatch | Wrong SAN rejected (`TLS_HOSTNAME_MISMATCH`) | PASS (Mocked) |
| F.9 | Suspended domain | Immediate `403 DOMAIN_SUSPENDED` in CS-TAME; actor & reason recorded; 0 DNS records deleted | PASS (Mocked) |
| F.10 | Released domain | Route deactivated; only `workflowOwned: true` DNS records deleted (MX preserved); 24h reclaim cooldown blocks immediate reassignment (`DOMAIN_RECLAIM_COOLDOWN_ACTIVE`) | PASS (Mocked) |
| F.11 | Cross-tenant hostname access | CS-TAME returns `403 TENANT_HEADER_MISMATCH` on forged `clientSuppliedTenantHeader` and foreign `verifiedTenantId`; `DomainLifecycleService` rejects foreign release (`TENANT_OWNERSHIP_MISMATCH`) | PASS (Mocked) |
| F.12 | Database unavailability | `PostgresCsTameRepository` throws `503` → CS-TAME returns `503 REGISTRY_UNAVAILABLE` (NEVER `404 UNKNOWN_DOMAIN`) | PASS (Mocked) |
| F.13 | PIAM rejection | `FeatureProvisioningOrchestrator` transitions to `failed` with 0 DB, deployment, or domain calls | PASS (Mocked) |
| F.14 | CS-IIME placement rejection | Cross-tenant placement (`PLACEMENT_OWNERSHIP_MISMATCH`), retired placement (`PLACEMENT_NOT_ACTIVE`), `curriculum-server` targeting (`CURRICULUM_SERVER_ISOLATION_VIOLATION`), and cross-registry tenant mismatch (`500 INVALID_ROUTING_CONFIGURATION`) all rejected fail-closed | PASS (Mocked) |

### Residual Security Blocker Requiring Remediation Before Production
- **Migration `110` RLS Policy (`B-01`):** `src/db/migrations/110_tenant_safe_domain_lifecycle_hardening.sql` (lines 126–133) creates `custom_domain_job_checkpoints_control_plane_policy` using raw session GUCs (`current_setting('app.control_plane_authorized', true) = 'true' OR tenant_id = current_setting('app.current_tenant_id', true)`) instead of the platform's HMAC-verified context functions (`production.is_verified_control_plane_context()`). This violates the platform's database security invariant and fails `npm run test:migrations:static`.

---

## 7. Registrar Capability Matrix

| Provider | Official API Verified | Domain Availability | Domain Registration | DNS Zone Read | DNS Zone Write | NS Inspect | NS Update (Auth-Gated) | Sandbox Tested Live | Commissioning Status |
|---|---|---|---|---|---|---|---|---|---|
| **GO54** (WHMCS DomainsReseller) | Yes (Protocol Implemented) | Yes (Mocked) | No (Blocked/Manual) | Yes (Mocked) | Yes (Mocked) | Yes (Mocked) | Yes (Explicit PIAM/Opt-in) | **No** | **BLOCKED** (No live sandbox/prod credentials + Defect `B-04`) |
| **Go45** | **No** (`PROVIDER_API_UNVERIFIED`, HTTP 501) | Unsupported | Unsupported | Unsupported | Unsupported | Unsupported | Unsupported | N/A | **PASS (Fail-Closed Verified)** — Permanently disabled until verified official API exists |
| **External DNS (Customer-Managed)** | Yes (N/A — Manual Instructions) | No | No | No | No | No | No | N/A | **PARTIAL** (Manual TXT/CNAME + public verification implemented; live ALB/DNS uncommissioned) |
| **Cloudflare** | Stub / Credentials Required | Config-gated | No | Config-gated | Config-gated | Config-gated | Config-gated | **No** | **NOT VERIFIED** |
| **Namecheap** | Stub / Credentials Required | Config-gated | Config-gated | Config-gated | Config-gated | Config-gated | Config-gated | **No** | **NOT VERIFIED** |
| **Google Cloud Domains** | Stub / Credentials Required | Config-gated | Config-gated | Config-gated | Config-gated | Config-gated | Config-gated | **No** | **NOT VERIFIED** |

---

## 8. DNS and TLS Acceptance

- **Implemented & Verified with Mocks:**
  - Five-state separation (`desiredState`, `providerExecutionState`, `publicDnsObservedState`, `ownershipVerificationState`, `destinationVerificationState`) cleanly distinguishes provider write success from public DNS propagation.
  - Conflict detection blocks clobbering existing conflicting `CNAME`/`A`/`AAAA` records while preserving unrelated `MX`, `SPF`, `DKIM`, and `DMARC` records.
  - Independent backend TLS probing checks connection, CA trust chain, SAN hostname match, certificate validity window, expiry countdown, and revocation hooks; caller-asserted TLS booleans are unconditionally rejected (`CALLER_ASSERTED_VERIFICATION_FORBIDDEN`).
  - Certificate expiry monitoring (`DomainLifecycleService.checkAndRenewCertificates`) alerts on expiring certificates, triggers renewal hooks, and requires independent TLS re-verification before transitioning back to `active`.
- **Defects & Unverified External Requirements:**
  - **Defect `B-04` (Apex Zone vs Subdomain Bug):** `createSchoolDomainProvisioningAdapter` (`server/domains/domainLifecycleService.ts:684`) passes full `hostname` to `DnsExecutionService.executeDnsProvisioning({ domainName })`, AND `DnsExecutionService` rejects `curriculumflow.com.ng` with `allowCanonicalPlatformDomain: false`. Automated GO54 DNS execution for both `school-slug.curriculumflow.com.ng` and `portal.school.edu.ng` will fail or fall back to manual DNS until `dnsZoneDomain` is separated from record `hostName` and parent-zone writes for validated school subdomains are explicitly supported.
  - **No Live Public DNS or CA TLS Issuance Verification:** Zero real public DNS propagation probes, zero Certificate Manager ACME/DNS-01 issuances, and zero live renewal cycles have been executed in GCP.

---

## 9. School Provisioning Integration Acceptance

- **Verified (Mocked):**
  - `FeatureProvisioningOrchestrator` integrates Stage 4b (`provisionAndVerifyDomain`) strictly after commercial eligibility, CFIPRE readiness, PIAM approval, database provisioning, migrations, storage provisioning, and Cloud Build runtime deployment.
  - Failure at any stage (DB, Cloud Build deployment, or domain DNS/TLS wait) transitions the operation to `failed` while preserving all previously completed checkpoints (`database`, `migrations`, `storage`, `applicationDeployment`) and refusing school activation (`operational`).
  - Duplicate submissions with the same `idempotencyKey` replay cleanly (`idempotentReplay: true`) without duplicate infrastructure mutations.
  - Safe retry (`retrySchoolProvisioningOperation`) resumes exclusively from the failed stage without re-executing completed upstream work.
  - Administrator activation (`completeAdministratorActivationAndCommission`) succeeds only after verified domain/TLS/HTTPS health and CS-TAME route registration.
- **Unverified / Blocking:**
  - `server/provisioning/fiveSuitesProvisioningAcceptance.test.ts` fails Scenario 46 (`111 !== 109` migration registry drift, Defect `B-01`).
  - No live end-to-end provisioning run has been executed against live Cloud SQL, Cloud Storage, Cloud Build, Cloud Run, GO54, or Cloud Workflows.

---

## 10. Domain Manager and Cloud Workflows Readiness

### 10.1 `curriculum-domain-manager` Cloud Run Job (`apps/jobs/domain-manager/`)
- **Status:** **`BLOCKED`**
- **Verified Strengths:** Durable checkpoint store (`PostgresDomainLifecycleRepository`), orchestration payload binding verification (`verifyOrchestrationPayloadBinding`), fail-closed `NODE_ENV=production` PostgreSQL requirement, and automated suspension/release/expiry commands exist in code.
- **Concrete Blockers Found:**
  1. **Dockerfile Missing Source Dependency (`B-02`):** `apps/jobs/domain-manager/Dockerfile` (lines 25–26) copies `server/csiime/specialistJobContracts.ts` and `server/csiime/ledgerRepository.ts` but **omits `server/csiime/jobOrchestrationContracts.ts`**, which `apps/jobs/domain-manager/index.ts` (line 53) imports. Container build will fail in Cloud Build.
  2. **Cloud Build Pipeline Validator Failure (`B-03`):** `deploy/cloud-build/build-curriculum-domain-manager.cloudbuild.yaml` fails `npm run validate:infra-jobs`, `apps/jobs/infraJobs.test.ts`, and `server/csiime/remediationSecurityGovernance.test.ts` on unconditional `$COMMIT_SHA` and `$BUILD_ID` capture.
  3. **Unpinned Manifest & Missing Secrets (`B-03`):** `deploy/cloud-run/job-domain-manager.yaml` still contains `@sha256:REPLACE_WITH_IMMUTABLE_DIGEST` and does not mount `GO54_API_USERNAME` / `GO54_API_KEY` secrets from Secret Manager.
  4. **Dedicated Placement & CS-IIME Route Sync Gap (`B-06`):** `apps/jobs/domain-manager/index.ts` (lines 329–331, 716–718) seeds records with hardcoded `deploymentModel: 'shared_multitenant'` and `targetServiceName: 'curriculum-flow'` instead of accepting explicit placement target fields, and `execute_dns_provisioning` / `verify_domain` do not update `control_plane.cs_iime_tenant_workload_routes`.
  5. **Schema Runtime Compatibility (`B-01`):** `PostgresDomainLifecycleRepository` writes `'verified'` / `'deleted'` into `production.custom_domain_bindings.execution_state`, which violates Migration `089`'s active `CHECK` constraint (`'not_started'`, `'executed'`, `'manual_dns_required'`, `'conflict_blocked'`, `'provider_unavailable'`, `'failed'`) when Migration `110` runs after `089`, and writes string actor IDs into `suspended_by UUID`.

### 10.2 Cloud Workflows (`deploy/workflows/school-provisioning-orchestrator.yaml`)
- **Status:** **`BLOCKED`**
- **Verified Strengths:** Contrary to stale earlier documentation claiming zero workflow files exist, `deploy/workflows/school-provisioning-orchestrator.yaml` (329 lines) IS present, calls authenticated backend endpoints `/api/v1/internal/provisioning/verify-gates` and `/api/v1/internal/provisioning/record-checkpoint` (both verified implemented in `server/csiime/internalProvisioningOrchestrationRoutes.ts`), and enforces fail-closed scope routing.
- **Concrete Blockers Found (`B-05`):**
  1. **Missing Cloud Run Job Execution Completion Polling:** Invoking `googleapis.run.v1.namespaces.jobs.run` returns an asynchronous Execution resource; the workflow immediately records `status: "COMPLETED"` without polling `executions.get` for terminal `Completed=True` condition or checking failure status.
  2. **Service Account Drift:** Workflow header declares `school-provisioning-workflow@curious-subject-477114-e4.iam.gserviceaccount.com`, while `docs/stage-4/PROVISIONING_COMPONENT_ACCEPTANCE.md` and foundation scripts reference `provisioning-orchestrator@curious-subject-477114-e4.iam.gserviceaccount.com`.
  3. **Zero Live Deployment / Execution:** Not deployed to GCP Cloud Workflows and never executed against real Cloud Run Jobs.

---

## 11. Production Infrastructure & Repository Blockers

### A. Repository Code, Schema & Packaging Blockers (Must Fix Before Any Build/Deploy)
| ID | Blocker | Affected Files | Impact |
|---|---|---|---|
| **B-01** | Migration `110` raw GUC RLS policy + unregistered migrations `110`/`111` + Migration `089`/`110` `execution_state` CHECK conflict + `suspended_by UUID` type mismatch | `src/db/migrations/110_tenant_safe_domain_lifecycle_hardening.sql`, `packages/shared-types/src/canonicalMigrationRegistry.ts`, `server/domains/domainLifecycleRepository.ts` | Breaks `test:migrations:static`, `fiveSuitesProvisioningAcceptance.test.ts`, RLS security policy, and live PG writes |
| **B-02** | `apps/jobs/domain-manager/Dockerfile` omits `server/csiime/jobOrchestrationContracts.ts` | `apps/jobs/domain-manager/Dockerfile` | Docker container build fails in Cloud Build |
| **B-03** | All 3 specialist job Cloud Build configs fail unconditional `$COMMIT_SHA`/`$BUILD_ID` validation + unpinned `@sha256:REPLACE_WITH_IMMUTABLE_DIGEST` + missing GO54 Secret Manager env bindings | `deploy/cloud-build/build-curriculum-domain-manager.cloudbuild.yaml` (+ deployer & project-factory pipelines), `deploy/cloud-run/job-domain-manager.yaml` | Blocks compliant image build and job deployment |
| **B-04** | Apex zone vs subdomain mismatch in `createSchoolDomainProvisioningAdapter` + `DnsExecutionService` blocking `curriculumflow.com.ng` parent zone | `server/domains/domainLifecycleService.ts`, `server/domains/dnsExecutionService.ts` | Prevents automated GO54 DNS execution for school subdomains and custom subdomains |
| **B-05** | Cloud Workflows lacks Cloud Run Job completion polling + SA mismatch (`school-provisioning-workflow` vs `provisioning-orchestrator`) | `deploy/workflows/school-provisioning-orchestrator.yaml` | False-positive `COMPLETED` checkpoints on failed jobs and IAM identity mismatch |
| **B-06** | Domain Manager Job hardcodes `shared_multitenant` / `curriculum-flow` on seeded records and omits `cs_iime_tenant_workload_routes` write | `apps/jobs/domain-manager/index.ts` | Breaks dedicated school workload routing via standalone Domain Manager job |

### B. Live Production Infrastructure & External Blockers
| ID | Blocker | Current State |
|---|---|---|
| **I-01** | GO54 Sandbox Account & Credentials | Not provisioned or tested live |
| **I-02** | GO54 Production API Credentials in Secret Manager (`GO54_API_USERNAME`, `GO54_API_KEY`) | Not provisioned or verified |
| **I-03** | Global External Application Load Balancer + Serverless NEGs + Static IP + Cloud Armor | Not provisioned; zero IaC manifests exist in `deploy/` |
| **I-04** | Google Cloud Certificate Manager Wildcard & Custom Domain TLS Pipeline | Not provisioned or tested live |
| **I-05** | Production PostgreSQL / Cloud SQL Migration Application (`089`, hardened `110`, `111`) | Not verified on live PG17 or applied to production |
| **I-06** | Artifact Registry Immutable Digest Build & Pin for `curriculum-domain-manager` | Not built or pinned |
| **I-07** | Live Cloud Workflows & Cloud Run Job Deployment + IAM Bindings | Not deployed or verified live (`liveBindingVerified: false`) |
| **I-08** | Live `APPROVED_INGRESS_IPS` & `EXPECTED_INGRESS_CNAME_TARGETS` Production Config | Still defaults to `ghs.googlehosted.com` with empty IP allowlist |
| **I-09** | Operational Monitoring, Alerting & Missing Runbook Artifacts | `MONITORING_ALERTING_AND_SLO_SPECIFICATION.md`, `BACKUP_RESTORE_AND_DR_RUNBOOK.md`, and `INCIDENT_RESPONSE_AND_ROLLBACK_PLAYBOOK.md` referenced by `production-readiness-gate-result.json` do NOT exist in `docs/production-readiness/`, and zero Cloud Monitoring alert policy manifests exist in `deploy/` |

---

## 12. Outstanding Approvals

No live mutation may proceed without explicit, logged approvals for each gate below:

1. **Engineering & Security Patch Sign-Off:** Remediation of blockers `B-01` through `B-06` and clean re-execution of all automated/static verification suites.
2. **Database & Security Architect Approval (PIAM):** Ephemeral PG17 migration acceptance and controlled production application of migrations `089`, remediated `110`/`112`, and `111`.
3. **Secret Manager & Registrar Commercial Approval:** Provisioning of GO54 sandbox credentials (Phase 2) followed by separate production approval for `GO54_API_USERNAME` and `GO54_API_KEY` in GCP Secret Manager.
4. **Cloud Build & IAM Change Approval:** Authoritative Cloud Build execution to build and pin immutable `@sha256:...` digests for `curriculum-domain-manager`, reconcile Cloud Workflows SA identity, and verify live IAM least-privilege bindings.
5. **Network & Ingress Change Approval:** Provisioning of Global External Application Load Balancer, Serverless NEGs, static IP, Certificate Manager DNS authorizations, and Cloud Armor WAF policies (Phases 0–2 of Section 3.2), plus separate approval for any future canonical 4-domain cutover (Phase 3).
6. **SRE / Operations Approval:** Creation and deployment of Cloud Monitoring alerts (certificate expiry < 14 days, CS-TAME 503 rate, Domain Manager job failures, GO54 API error spikes) and missing DR/incident playbooks.

---

## 13. Production Commissioning Checklist & Recommended Commissioning Sequence

### 13.1 Mandatory 16-Item Production Commissioning Checklist

| # | Commissioning Gate | Status | Evidence Summary |
|---|---|---|---|
| 1 | **Application code readiness** | **PARTIAL** | Core verification, CS-TAME routing, CS-IIME isolation, and orchestrator recovery pass mocked tests; blocked by `B-04` (apex-zone bug) and `B-06` (Domain Manager job dedicated-routing/route-sync gap) |
| 2 | **Database migration readiness** | **BLOCKED** | `npm run test:migrations:static` FAILS (Migration `110` raw GUC RLS + unregistered `110`/`111`), Scenario 46 FAILS (`111 !== 109`), `089`/`110` `execution_state` CHECK conflict, and zero live PG17 execution |
| 3 | **GO54 sandbox readiness** | **NOT VERIFIED** | Mocked HTTP tests pass (`Scenario C`), but no real GO54 sandbox account, credentials, or live API call has been executed |
| 4 | **GO54 production credentials** | **BLOCKED** | Not provisioned in GCP Secret Manager and not mounted in `deploy/cloud-run/job-domain-manager.yaml` |
| 5 | **DNS provider readiness** | **PARTIAL** | GO54 adapter & Go45 fail-closed 501 verified with mocks; blocked for automated execution by `B-04` and absence of live credentials |
| 6 | **Public DNS verification** | **NOT VERIFIED** | `TrustedDomainVerificationService` verified with mocked probes only; zero live public DNS propagation tests executed |
| 7 | **TLS issuance and renewal** | **NOT VERIFIED** | TLS probe & renewal state machine verified with mocks only; zero live Google Cloud Certificate Manager issuance or ACME renewal verified |
| 8 | **CS-TAME authoritative routing** | **PASS** *(Code/Mocked)* / **NOT VERIFIED** *(Live)* → **PARTIAL** | 27/27 CS-TAME tests + Scenario E & F pass; live PostgreSQL CS-TAME query execution and production traffic routing remain unverified |
| 9 | **CS-IIME integration** | **PARTIAL** | Placement, dedicated isolation, and route verification logic pass (107/109); 2 tests in `remediationSecurityGovernance.test.ts` FAIL due to Cloud Build pipeline validator (`B-03`) |
| 10 | **PIAM integration** | **PARTIAL** | Fail-closed PIAM gating and `/api/v1/internal/provisioning/verify-gates` pass mocked tests; live PIAM production coordination has not been executed |
| 11 | **Domain Manager runtime readiness** | **BLOCKED** | Dockerfile missing `jobOrchestrationContracts.ts` (`B-02`), placeholder digest (`B-03`), missing GO54 secrets, dedicated placement gap (`B-06`), and live PG schema conflict (`B-01`) |
| 12 | **Cloud Workflows readiness** | **BLOCKED** | Missing Cloud Run Job completion polling, SA mismatch (`B-05`), and not deployed or executed live in GCP |
| 13 | **Cloud Build deployment readiness** | **BLOCKED** | `verify:cicd-authority` passes, but `npm run validate:infra-jobs`, `apps/jobs/infraJobs.test.ts`, and `remediationSecurityGovernance.test.ts` FAIL on unconditional `$COMMIT_SHA`/`$BUILD_ID` validation across all 3 specialist job pipelines (`B-03`) |
| 14 | **GCP ingress configuration** | **BLOCKED** | Canonical 4 domains run on beta Cloud Run Domain Mappings; zero Global External ALB / Serverless NEG / Certificate Manager / Cloud Armor IaC or live resources exist for school custom domains |
| 15 | **Operational monitoring and alerting** | **BLOCKED** | Referenced SLO/monitoring/DR/incident docs missing from `docs/production-readiness/`; zero Cloud Monitoring alert policy manifests exist in `deploy/` |
| 16 | **Recovery and incident procedures** | **PARTIAL** | Automated multi-stage retry & checkpoint preservation pass mocked tests (`Scenario G`) and `PRODUCTION_ROLLBACK_AND_RECOVERY_RUNBOOK.md` exists; missing dedicated DR/incident playbooks and zero live chaos/recovery drills executed |

### 13.2 Recommended Controlled Commissioning Sequence

Execute strictly in order; do **NOT** advance to the next gate until the prior gate passes with recorded evidence:

1. **Gate 0 — Surgical Repository Remediation (Code & Schema):**
   - Fix `B-01`: Replace raw session GUC predicates in Migration `110` (or additive corrective migration if `110` was ever applied anywhere) with `production.is_verified_control_plane_context()`, reconcile `execution_state` CHECK values and `suspended_by` type (`TEXT`), and register `110` & `111` in `CANONICAL_MIGRATION_REGISTRY`.
   - Fix `B-02`: Add `COPY server/csiime/jobOrchestrationContracts.ts ./server/csiime/jobOrchestrationContracts.ts` to `apps/jobs/domain-manager/Dockerfile`.
   - Fix `B-03`: Remediate unconditional `$COMMIT_SHA` and `$BUILD_ID` capture in all 3 specialist job Cloud Build pipelines and add GO54 Secret Manager bindings to `deploy/cloud-run/job-domain-manager.yaml`.
   - Fix `B-04`: Separate apex `dnsZoneDomain` from record `hostName` in `createSchoolDomainProvisioningAdapter` and allow validated school subdomain writes into the `curriculumflow.com.ng` parent zone inside `DnsExecutionService` without permitting apex takeover.
   - Fix `B-05`: Add Cloud Run Job execution completion polling to `deploy/workflows/school-provisioning-orchestrator.yaml` and unify the workflow service account name across workflow YAML and IAM specs.
   - Fix `B-06`: Accept explicit placement/service target fields in `apps/jobs/domain-manager/index.ts` and synchronize verified routes to `control_plane.cs_iime_tenant_workload_routes`.
   - Re-run all 7 test categories + `npm run test:migrations:static` + `npm run validate:infra-jobs` until **0 failures**.

2. **Gate 1 — Ephemeral PostgreSQL 17 & Isolated Docker Verification (Cloud Build Dry Run):**
   - Run `npm run test:postgres:acceptance` against ephemeral PostgreSQL 17 with migrations `001`–`111` applied sequentially.
   - Execute isolated Docker build of `apps/jobs/domain-manager/Dockerfile` via Cloud Build from a clean tagged Git commit SHA; record immutable `@sha256:...` digest.

3. **Gate 2 — GO54 Sandbox External Verification:**
   - Provision non-production GO54 sandbox credentials; execute read-only availability/zone reads and write/readback/cleanup tests against a disposable sandbox domain; confirm unrelated MX/SPF preservation and error handling against the live GO54 API.

4. **Gate 3 — GCP Ingress, Secrets, Monitoring & Job Commissioning (Approval-Gated):**
   - Provision Global External Application Load Balancer, Regional Serverless NEGs, reserved static IP, Cloud Armor WAF, and Google Cloud Certificate Manager DNS authorizations (keeping existing canonical 4-domain Cloud Run Domain Mappings untouched).
   - Provision production GO54 secrets in Secret Manager and configure `APPROVED_INGRESS_IPS` + `EXPECTED_INGRESS_CNAME_TARGETS`.
   - Deploy Cloud Monitoring alerts and publish missing SLO/DR/incident response runbooks.
   - Deploy `curriculum-domain-manager` (pinned `@sha256:...` digest) and `school-provisioning-orchestrator` Cloud Workflow; verify live IAM least-privilege bindings.

5. **Gate 4 — Controlled Canary Commissioning (Disposable School Only):**
   - Execute one full end-to-end provisioning of a disposable canary school on `canary-accept.curriculumflow.com.ng` and one disposable external test domain through the live ALB, GO54, Certificate Manager, CS-TAME, and Cloud Workflows.
   - Verify live public DNS, CA-issued TLS, `/healthz` identity, suspension (`403 DOMAIN_SUSPENDED`), and clean release (only workflow-owned DNS deleted).

6. **Gate 5 — Formal Go-Live Sign-Off:**
   - Update `production-readiness-gate-result.json` with the verified Git commit SHA, live commissioning evidence, and explicit PIAM/executive sign-off before admitting live customer schools.
