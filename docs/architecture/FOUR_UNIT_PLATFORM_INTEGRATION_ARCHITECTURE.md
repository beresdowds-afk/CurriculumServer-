# Curriculum Server — Four-Unit Platform Integration & Production Reconciliation Architecture

> **Status**: Authoritative Architecture Reconciliation & Target-State Integration Specification  
> **Repository**: `beresdowds-afk/CurriculumServer-`  
> **Governing Rule**: Consolidate, integrate, complete, and production-harden existing specialist engines without introducing duplicate orchestrators, migration runners, traffic authorities, billing systems, authentication systems, or infrastructure execution engines.

---

## 1. Evidence-Based Engine & Service Inventory

Every component below is classified strictly by verified repository evidence (not directory or doc existence alone):

| Engine / Service | Authoritative Responsibility | Actual Repository Paths | Classification | Key Limitations / Integration Status |
|---|---|---|---|---|
| **Central IAM** | Platform identity, customer authentication, institutional ownership, platform RBAC | `server/authorization/platformAdminGoogleSsoService.ts`, `centralOwnershipService.ts`, `centralOwnershipAssertionService.ts`, `server/onboarding/customerAuthAndOnboardingService.ts` | **Implemented & integrated** (reconciled in Unit 1) | Platform admin SSO and Central Ownership existed; customer-facing Central IAM onboarding authentication & cross-surface continuity added in Unit 1 (strictly separate from `super_admin` and SIRAT). |
| **SIRAT** | School-instance authentication & authorization (`v1.0.0`) | `server/authorization/siratAuthService.ts`, `siratRoutes.ts`, `src/components/SchoolAuthPortal.tsx`, Migrations `052`, `085` | **Implemented & integrated** | Enforces per-instance isolation, explicit Google PKCE linking, refresh rotation/reuse family revocation, Central IAM non-bypass, first-admin onboarding. Live Google OIDC credentials & Postgres deployment remain production prerequisites. |
| **Institutional Verification Engine** | Institutional legal, educational authorization & representative KYC verification (6-month KYC grace period) | `server/verification/institutionalVerificationServices.ts`, `institutionalVerificationRepository.ts`, `institutionalVerificationRoutes.ts`, `premblyVerificationAdapter.ts`, `compliancePolicyService.ts`, Migration `082` | **Implemented & integrated** (connected to onboarding in Unit 1) | Prembly adapter requires live SCME-managed Prembly credentials for production verification; 6-month deferred individual KYC grace period preserved. |
| **IIAPE** | Intelligent Instance Architecture & Provisioning Engine; versioned architecture evaluation | `server/iiape/durableIiapeService.ts`, `src/services/iiapEngineService.ts`, `src/types/iiapEngine.ts`, `src/components/IIAPEControlPortal.tsx`, Migration `086` | **Implemented & integrated** (upgraded from static in-memory in Unit 2) | Replaced in-memory profile array with durable PostgreSQL repository (`iiape_architecture_profiles` / `iiape_profile_versions`), canonical 15-feature composition lock, and Shared-Supabase vs Dedicated-Cloud-SQL database policy. |
| **Canonical 15-Feature Manifest** | Canonical school feature definitions (`F0–F15`) & identifiers | `server/cfipre/canonical15FeatureManifest.ts`, `src/data/canonicalSchoolFeatureCatalog.ts`, `packages/shared-types/src/canonicalSchoolFeatureArchitecture.ts` | **Implemented & integrated** | Authoritative manifest; enforces mandatory F0 (`school_instance_iam`) and independent F15 child capabilities. |
| **Provisioning Composition Engine** | Converts selected suites & individual features into validated, deduplicated deployment composition | `src/data/provisioningCompositionEngine.ts` | **Implemented & integrated** (wired into IIAPE & onboarding in Units 1–2) | Dependency-aware, cycle-safe, prevents unselected F15 child auto-activation, outputs immutable composition hash. |
| **CFIPRE** | Feature intelligence, requirements, readiness attestation & config validation | `server/cfipre/readinessAndConfigService.ts`, `provisioningEngine.ts`, `migrationOrchestrationService.ts`, `scriptExecutionRegistry.ts`, `routes.ts` | **Implemented & integrated** | Provides real readiness attestations to `FeatureProvisioningOrchestrator` and coordinates applicable migrations via the authoritative PostgreSQL Migration Engine. |
| **Provisioning Readiness Engine** | Supports readiness evaluation & dependency graph resolution | `server/features/provisioningReadinessEngine.ts` | **Implemented & integrated** | Subordinate support module to CFIPRE & `FeatureProvisioningOrchestrator`; not a competing CFIPRE authority. |
| **FeatureProvisioningOrchestrator** | Primary feature-provisioning lifecycle coordinator (`DISCOVER -> ... -> ACTIVATE`) | `server/features/provisioningOrchestrator.ts`, `server/features/provisioningReadinessRoutes.ts` | **Implemented & integrated** (repaired in Unit 3) | Previously mounted in `server.ts` with `csiimeEngine: null`; now wired to shared `CsIimeExecutionEngine`, `PiamVerificationAdapter`, IIAPE profile version, commercial entitlement, DB readiness, Storage, Domain, CS-TAME, and CMAG. |
| **CIPA** | Provisioning intelligence & natural-language workflows within approved boundaries | `server/cipaAgentService.ts`, `src/components/CipaProvisioningAgentPortal.tsx` | **Implemented, advisory-bounded** | Assists with planning and diagnostics; never bypasses PIAM, CS-IIME, or `FeatureProvisioningOrchestrator`. |
| **PIAM** | Privileged Infrastructure Authorisation Manager | `server/piamVerificationAdapter.ts`, `server/p1PiamVerification.test.ts` | **Implemented & integrated** | Enforces contract-hash-bound single-use approval verification for GCP project creation, Cloud Billing association, and privileged financial provider onboarding. |
| **CS-IIME** | Infrastructure discovery, planning, authorization governance & execution | `server/csiime/*` (`executionEngine.ts`, `executionPlanner.ts`, `discoveryService.ts`, `executionPolicyEngine.ts`, `authorizationGovernance.ts`, `cloudBuildExecutionAdapter.ts`, `providerAdapters.ts`, `operationAdapters.ts`, `capacityAndPlacementEngine.ts`, `infrastructureRequirementsContract.ts`, `ledgerRepository.ts`, `shellScriptGovernanceService.ts`) | **Implemented & integrated** (not live-GCP-qualified without approval) | Google Cloud Build is the sole authoritative deployment/execution plane via `cloudBuildExecutionAdapter.ts`. Legacy `githubActionsAdapter.ts` has been permanently deleted and `/api/v1/csiime/github/*` routes return HTTP 410 Gone. Live GCP operations require explicit infrastructure approval. |
| **PostgreSQL Migration Engine** | Authoritative SQL migration discovery, preflight checksum verification & execution | `server/db/migrations.ts`, `scripts/verify-migrations-static.ts`, `src/db/migrations/001..086` | **Implemented & integrated** | Single authoritative migration runner with advisory locking, preflight integrity checks, and Supabase compatibility. |
| **Database Adapters & Provisioning** | Shared Supabase vs Dedicated Cloud SQL provider adapters & tenant DB provisioning | `server/db/adapters/supabasePostgresAdapter.ts`, `cloudSqlPostgresAdapter.ts`, `standardPostgresAdapter.ts`, `server/tenantDatabaseProvisioner.ts`, `server/storageAndDatabaseManager.ts` | **Implemented & integrated** | Enforces Shared = Supabase PostgreSQL (RLS) and Dedicated/Standalone = Cloud SQL PostgreSQL only when approved. Provisioning remains strictly distinct from SQL migration execution. |
| **CS-TAME** | Platform-wide traffic allocation, fairness, noisy-neighbour protection, DB connection budgets & enforcement | `server/cstame/*` (`trafficGovernanceManager.ts`, `policyEngine.ts`, `distributedCoordinator.ts`, `applicationRouter.ts`, `workloadScheduler.ts`, `noisyNeighbourEngine.ts`, `trafficIntelligence.ts`, `repository.ts`, `cloudSqlTelemetry.ts`, `billingIntegration.ts`, `requestPathMiddleware.ts`) | **Implemented & integrated** (expanded in Unit 3) | Mounted on `/api`, wraps all 6 rate limiters and Central AI Gateway, enforces 5-dimensional identity (`platform:tenant:instance:service:capability`), and emits auditable capacity-expansion recommendations to CS-IIME without self-provisioning. |
| **CS-SCME** | Central Secrets and Credentials Management Engine | `server/scme/*` (`scmeService.ts`, `postgresScmeRepository.ts`, `scmeRoutes.ts`, `scmeBackendProxy.ts`, `kmsKeyManagement.ts`, Migrations `075`, `078`, `080`) | **Implemented & integrated** (GCP dedicated service awaits live approval) | Confirmed canonical identity = **Central Secrets and Credentials Management Engine**, completely distinct from CS-IIME and PostgreSQL Migration Engine. Supports `remote_proxy` (standalone `curriculum-scme`) and `embedded_fallback`. |
| **CMAG** | Central Messaging Gateway (Resend email + Sendchamp SMS/WhatsApp) | `server/messaging/*` (outbox, OTP service, Resend adapter, Sendchamp adapter, `cmagCommercialUsageBridge.ts`) | **Implemented & integrated** | Preserves Resend for email and Sendchamp through CMAG for SMS/WhatsApp. Messaging failures never falsify commercial or provisioning state. |
| **Central Storage** | Authoritative tenant-aware storage service | `server/storage/centralStorageService.ts`, `server/storageAndDatabaseManager.ts` | **Implemented & integrated** | Enforces tenant/instance path isolation; verified prior to school activation. |
| **Payment, Price Book & Billing Services** | Authoritative Price Book, commercial agreements, payment verification, entitlements | `server/commercial/*`, `server/billing/*`, `server/billingPaymentsProxy.ts`, `server/onboarding/commercialEntitlementService.ts`, Migrations `071–074`, `084`, `086` | **Implemented & integrated** (live PSP settlement requires configured provider credentials) | Binds customer, institution, approved IIAPE profile ID + version, canonical feature composition, agreement, payment/zero-payment entitlement, and provisioning run immutably. |
| **Custom Domain Service** | Domain verification, DNS/TLS readiness & routing | `server/domains/customDomainService.ts`, `src/services/domainRouter.ts` | **Implemented & integrated** | Manual DNS/TLS actions remain explicitly `pending` until independently verified. |
| **Disaster Recovery & Production Hardening** | Backup/recovery, resilience, operational hardening controls | `server/dr/disasterRecoveryEngine.ts`, `server/productionHardeningEngine.ts`, `server/serverProductionHardening.ts` | **Implemented & integrated** (staging/production qualification requires live environment) | Enforces health checks, backup metadata, and audit completeness. |
| **Student, HR (CF-HR), AI & Textbooks** | School-instance functional lifecycles & central academic services | `server/db/schoolAdministrationRepository.ts`, `server/students/studentTranscriptService.ts`, `server/hr/hrManagementService.ts`, `server/ai/gatewayService.ts`, `server/textbooks/centralTextbookStorage.ts` | **Implemented & integrated** (hardened in Unit 4) | Interschool student transfers explicitly excluded (`410`); Principal-approved student transcript workflow & Principal-approved teacher resignation/retirement workflows enforced durably. |

---

## 2. Orchestrator & Controller Reconciliation (17 Items)

| # | Component | Authority & Status | Disposition |
|---|---|---|---|
| 1 | `FeatureProvisioningOrchestrator` | **Authoritative primary feature-provisioning coordinator** | **Retain & extend** — wired to CS-IIME, PIAM, CFIPRE, IIAPE, commercial entitlement, DB, Storage, Domain, CS-TAME, CMAG. |
| 2 | `CFIPRE Provisioning Engine` (`server/cfipre/provisioningEngine.ts`) | **Authoritative feature intelligence & requirements planner** | **Retain** — feeds requirements & readiness into `FeatureProvisioningOrchestrator`. |
| 3 | `CIPA` (`server/cipaAgentService.ts`) | **Advisory provisioning assistant** | **Retain** — strictly bounded; cannot execute infrastructure or bypass PIAM. |
| 4 | `IIAPE` (`server/iiape/durableIiapeService.ts` + `src/services/iiapEngineService.ts`) | **Authoritative architecture evaluation & versioning engine** | **Retain & upgraded to durable PostgreSQL**. |
| 5 | `CFIPRE Migration Orchestration Service` | **Migration workflow coordinator** | **Retain** — delegates SQL execution strictly to `server/db/migrations.ts`. |
| 6 | `GCPProvisioningOrchestrationEngine` (`server/gcpProvisioningEngine.ts`) | **Legacy / subordinate GCP adapter helper** | **Subordinate to CS-IIME** — must not run as an independent production orchestrator. |
| 7 | `CS-IIME` (`server/csiime/*`) | **Authoritative infrastructure discovery, planning, governance & execution** | **Retain & wired into `FeatureProvisioningOrchestrator`**. |
| 8 | `CS-TAME` (`server/cstame/*`) | **Authoritative platform traffic governance & enforcement** | **Retain & linked to CS-IIME via auditable capacity recommendation contract**. |
| 9 | `SchoolProvisioningRepository` (`server/db/schoolProvisioningRepository.ts`) | **Authoritative school/tenant/instance/invitation persistence** | **Retain** — hardened activation gate enforces all mandatory checks. |
| 10 | Legacy `TenantProvisioningEngine` (`src/services/tenantProvisioningEngine.ts`) | **Legacy / superseded client-side helper** | **Deprecated** — never used as a production provisioning engine. |
| 11 | Documented `curriculum-provisioning-orchestrator` Cloud Workflows concept | **Documented concept, not implemented** | **Do not duplicate** — Cloud Build + `FeatureProvisioningOrchestrator` + CS-IIME govern execution. |
| 12 | Previously designed Provisioning Controller | **Historical concept** | **Do not create** — `FeatureProvisioningOrchestrator` + `customerOnboardingPortalService` cover coordination without a competing controller. |
| 13 | Provisioning Agent Runtime | **Subordinate CIPA runtime** | **Bounded to advisory CIPA workflows**. |
| 14 | Project Factory (`server/csiime/projectProvisioningWorkflow.ts`) | **CS-IIME governed project creation workflow** | **Retain under CS-IIME + PIAM human approval gate** — never triggered for shared instances. |
| 15 | Infrastructure Deployer | **Cloud Build + CS-IIME adapters** | **Authoritative via Cloud Build & CS-IIME** — GitHub Actions is NOT a production deployment authority. |
| 16 | Domain Manager (`server/domains/customDomainService.ts`) | **Authoritative Custom Domain Service** | **Retain & verified during activation**. |
| 17 | Payment Provider Provisioning (`server/paymentConnectivity/providerOnboardingContract.ts`, `apps/school-instance-payment-provisioning/server.ts`, `server/security/googleRuntimeAuth.ts`) | **Separated PSP onboarding & per-school payment runtime provisioning** (legacy Phase 4 `server/paymentProviderProvisioning.ts`, `server/paymentProviderProvisioning.test.ts`, and `deploy/cloud-run/curriculum-payment-provider-provisioner-job.yaml` retired) | **Retain under PIAM human approval gate & strict 5-workload separation** (`school-instance-payment-provisioning`, `school-payment-provider-runtime`, central `curriculum-payment-provider-provisioner`, `curriculum-billing-payments`, and `curriculum-scme`). |

---

## 3. Target-State End-to-End Customer-to-School Activation Sequence

```
[Customer]
   │ 1. Authenticate (Central IAM — distinct from super_admin & SIRAT)
   ▼
[Central IAM Customer Auth] ──(Cross-surface token: curriculumserver.com.ng <-> curriculumflow.com.ng)
   │ 2. Register Institution & Save/Resume Onboarding Application
   ▼
[Customer Onboarding Portal Service] ◄──► [Institutional Verification Orchestrator]
   │   (Preserves 6-month individual representative KYC grace period)
   │ 3. Select Suites/Features -> [Provisioning Composition Engine (F0–F15)]
   │ 4. Evaluate Architecture  -> [Durable IIAPE Service (v1, v2...)]
   │      Shared => Supabase PostgreSQL (RLS) | Dedicated => Cloud SQL (Approval-gated)
   │ 5. Commercial Proposal (Authoritative Price Book) -> Customer Agreement Acceptance
   │ 6. Server-Side Payment Verification OR Authorized Zero-Payment Waiver
   │      -> Immutable Commercial Entitlement bound to (Customer, Institution, IIAPE Profile+Version, CompositionHash)
   ▼
[FeatureProvisioningOrchestrator] (Primary Coordinator: DISCOVER..ACTIVATE)
   ├──► [CFIPRE] Real readiness attestation & migration plan
   ├──► [PIAM] Mandatory approval verification for privileged ops (GCP Project / Billing / PSP)
   ├──► [SchoolProvisioningRepository] Durable school/tenant/instance persistence
   ├──► [CS-IIME Execution Engine] Immutable plan, leases, execution & independent verification
   ├──► [DB Provisioning + PostgreSQL Migration Engine] Allocation + SQL migrations + RLS isolation verify
   ├──► [Central Storage + Custom Domain Service] Bucket isolation + DNS/TLS readiness
   ├──► [CS-TAME] 5-D quota & DB connection budget allocation (Platform:Tenant:Instance:Service:Capability)
   ├──► [CMAG] Durable operational notifications (Resend email, Sendchamp SMS/WhatsApp)
   └──► [SIRAT v1.0.0] Mandatory school-instance auth verification + First-Admin invitation/onboarding
   │
   ▼ 7. Independent Health & Activation Readiness Gate (all 16 checks MUST pass)
[Active School Instance] (Subdomain / Custom Domain -> InstanceHomepageContainer -> SIRAT Login)
```

---

## 4. Database Provider & Migration Architecture

- **Shared deployments (Default)**: `supabase_postgresql` (`shared_database_rls` or `dedicated_schema_isolated`). Row-Level Security (`FORCE ROW LEVEL SECURITY`) and tenant-bound transaction contexts (`withTenantTransaction`) prevent cross-tenant access. Never creates Cloud SQL or a separate GCP project.
- **Dedicated / standalone deployments**: `cloud_sql_postgresql` (`dedicated_database`, `dedicated_cloud_sql_instance`, or `customer_owned_database`) permitted **only** when approved in the IIAPE profile and authorized through PIAM/CS-IIME governance.
- **Strict Separation**: Database resource provisioning (`tenantDatabaseProvisioner` / CS-IIME) is strictly separate from SQL migration execution (`server/db/migrations.ts`, coordinated by `CFIPRE Migration Orchestration Service`).
- **Acceptance**: Readiness requires verified provider/instance, tenant allocation, migration version match, schema/indexes/constraints, RLS isolation verification, connection budget, and independent health probe.

---

## 5. CS-SCME Dedicated GCP Infrastructure & IAM Plan (Approval-Gated — No Live Mutation Executed)

CS-SCME is confirmed as the **Central Secrets and Credentials Management Engine** (`server/scme/`). Live GCP creation/modification is **not** executed automatically and awaits explicit approval of the following exact resource plan:

- **GCP Project**: `curious-subject-477114-e4` (Project Number: `797788066041`)
- **Region**: `europe-west1`
- **Dedicated Cloud Run Service**: `curriculum-scme`
  - Allocation: `1 vCPU`, `1 GiB RAM`
  - Ingress: `internal` (private only, IAM-authenticated invocation, `--no-allow-unauthenticated`)
  - Scaling: `min-instances=1`, `max-instances=5` (subject to cost/operational review)
- **Dedicated Runtime Identity**: `scme-runtime@curious-subject-477114-e4.iam.gserviceaccount.com`
  - Least-privilege secret-level bindings (`roles/secretmanager.secretAccessor` scoped per secret resource — NO project-wide `roles/secretmanager.admin`)
  - Scoped KMS permissions (`roles/cloudkms.cryptoKeyEncrypterDecrypter` / `signerVerifier` on dedicated key only)
  - Scoped PostgreSQL control-plane client access (`curriculum_runtime` least-privilege role)
- **Dedicated Artifact Registry**: `europe-west1-docker.pkg.dev/curious-subject-477114-e4/curriculum-scme`
- **Dedicated Cloud KMS**: Key ring `curriculum-scme-kr` (`europe-west1`), key `scme-envelope-key`
- **Reused Approved Infrastructure (NO new duplicates created)**: Existing Secret Manager, existing control-plane PostgreSQL infrastructure, existing `curriculum-server-vpc`, and existing Private Service Access configuration.
- **Authorized Callers**: `unified-backend` runtime service account (`roles/run.invoker` on `curriculum-scme` only) and Cloud Build deployment SA (`cloudbuild-deploy-sa`).
- **Build & Deployment Authority**: Cloud Build exclusively.

---

## 6. CS-TAME Integration & Enforcement Map

- **Five-Dimensional Identity**: `platform_id : tenant_id : application_instance_id : service_id : capability_id`.
- **Active Enforcement Points**:
  1. `/api` authoritative request-path gateway (`createAuthoritativeCsTameGatewayMiddleware`).
  2. All 6 domain rate limiters in `server.ts` delegated through `csTameManager` (zero competing independent rate limiters).
  3. Central AI Gateway (`AiGatewayTrafficController` bound to `csTameManager`).
  4. Database pool connection budgets (`getPoolMetrics()` + Cloud SQL connection governance).
  5. Provisioning workload scheduling & tenant/instance allocation setup during `FeatureProvisioningOrchestrator` runs.
  6. Auditable CS-TAME -> CS-IIME capacity-expansion recommendation contract (`production.cstame_capacity_recommendations`), preserving strict separation: CS-TAME recommends and governs; CS-IIME plans and executes under approval governance.

---

## 7. Student & Teacher School-Instance Lifecycle Rules

### Student Lifecycle (Zero Interschool Transfer)
- **Explicit Exclusion**: Curriculum Server **never** performs interschool transfers, cross-school student migration, or transfer-in/transfer-out coordination (`external_transfer` returns `410 INTERSCHOOL_TRANSFER_NOT_SUPPORTED`; legacy `InterSchoolTransferManager` is retired and unmounted).
- **Route A — Full School Cycle Completion**: `graduate` records completion status, academic history, results, approval, and immutable audit trail.
- **Route B — Principal-Approved Transcript**:
  - Initiated by the authenticated **student** (own record) OR a verified **parent/guardian** (`production.guardians` + active `student_guardians` consent).
  - Reviewed by school authority; **only the Principal** (`principal` role) can approve or reject. Parents/students cannot approve.
  - Downloadable official transcript artifact is generated **only after Principal approval**, accessible only to authorized applicant/school leadership, with complete audit logging. Requesting a transcript does not automatically close the student's lifecycle.

### Teacher / Staff Lifecycle (CF-HR)
- **Route A — Resignation** & **Route B — Retirement**:
  - Multi-stage durable workflow (`production.hr_separation_applications`): `submitted` -> `in_clearance` -> `clearance_completed` (notice, clearance, handover, benefits) -> `principal_approved` / `principal_rejected`.
  - **Mandatory Principal final approval**: Only the school Principal (`principal` role) may grant final approval after due clearance processing.
  - Ordinary HR updates (`PATCH /api/v1/staff/:staffId` / `updateEmployee`) are blocked from directly setting `status` to `retired` or `departed` without an approved separation application.
  - Upon Principal approval, durable `hr_separation_records` and immutable employment history are recorded, and school-instance access/sessions/membership are revoked on or according to the approved effective date.

---

## 8. Public Entry Points & Legacy Retirement Plan

- **Authoritative Curriculum Server Homepage**: `src/components/CurriculumServerPublicHome.tsx` mounted via `apps/curriculum-server/src/App.tsx` (`curriculumserver.com.ng`), consuming published pricing exclusively from the Authoritative Price Book.
- **Authoritative Curriculum Flow Homepage**: `src/components/CurriculumFlowPublicHome.tsx` mounted via `apps/curriculum-flow/src/App.tsx` (`curriculumflow.com.ng`).
- **School-Instance Routing**: `InstanceHomepageContainer.tsx` & `InstanceBrandedHomepage.tsx` serve school subdomains and custom domains, never falling back to corporate homepages.
- **Retired Legacy Components**:
  - `src/components/CurriculumServerLandingPage.tsx` (retired & deleted after migrating verified walkthrough, capacity estimator without hardcoded pricing, and journey guidance into `CurriculumServerPublicHome.tsx`).
  - `src/components/CurriculumServerPublicHero.tsx` (retired & deleted — contained hardcoded duplicate pricing and browser-generated tenant IDs).
  - `server/interSchoolTransferManager.ts` (retired & blocked in production; never mounted).
  - `src/services/tenantProvisioningEngine.ts` (legacy client helper; non-authoritative).
  - `src/components/ProvisionSchoolModal.tsx` (strictly administrative UI; never used as production browser-side provisioning).

---

## 9. Qualification Matrix (Honest Status Separation)

| Capability Area | Implemented | Unit / Automated E2E Tested | Staging-Qualified | Production-Qualified |
|---|---|---|---|---|
| Central IAM Customer Auth & Save/Resume Onboarding | Yes | Yes | Pending live DB + Google OIDC client | Pending staging sign-off |
| Durable IIAPE + Canonical 15-Feature Composition | Yes | Yes | Pending live migration `086` | Pending staging sign-off |
| Commercial Proposal, Entitlement & Payment Binding | Yes | Yes | Pending live Paystack/Flutterwave keys & webhooks | Pending live PSP reconciliation |
| `FeatureProvisioningOrchestrator` + CS-IIME + PIAM + DB + CS-TAME | Yes | Yes | Pending live Cloud Build / GCP staging | Pending live GCP/Supabase qualification |
| CS-SCME Dedicated Cloud Run Service (`curriculum-scme`) | App + Proxy Yes | Yes | Pending explicit GCP resource approval | Pending explicit GCP approval & deployment |
| Student Transcript Workflow (Zero Interschool Transfer) | Yes | Yes | Pending live migration `086` | Pending staging sign-off |
| Teacher Resignation & Retirement (Principal Approval) | Yes | Yes | Pending live migration `086` | Pending staging sign-off |
| Public Homepage Consolidation (`Server` & `Flow`) | Yes | Yes | Pending domain cutover verification | Pending production deployment |
