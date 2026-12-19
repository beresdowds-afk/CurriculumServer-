# Curriculum Server — School Intelligence Layer (SIL) Architecture & Implementation Plan

## Phase 1 — Repository Inspection Report (Read-Only Findings)

The following authoritative modules, interfaces, and schemas already exist in the repository and are reused directly without introducing competing orchestrators, billing engines, or identity planes:

| Architectural Role | Authoritative Repository Files | Key Symbols / Schemas |
|---|---|---|
| **Standard School Provisioning Blueprint** | `src/data/applicationInstanceConfiguration.ts`, `packages/shared-types/src/apiContracts.ts`, `server/schoolProvisioning.ts` | `ApplicationBuilderConfigurationV1`, `buildApplicationInstanceConfiguration()`, `validateApplicationInstanceConfiguration()`, `validateSchoolProvisioningRequest()` |
| **School Provisioning Repository & Tenant/Feature Provisioning** | `server/db/schoolProvisioningRepository.ts`, `src/db/migrations/001–087` | `SchoolProvisioningRepository.provisionSchool()`, `production.schools`, `production.application_instances`, `production.application_instance_configurations`, `production.application_templates`, `SiratAuthService.provisionSiratFoundationInTransaction()` |
| **CFIPRE & Provisioning Orchestrator** | `server/cfipre/readinessAndConfigService.ts`, `server/cfipre/provisioningEngine.ts`, `server/cfipre/canonical15FeatureManifest.ts`, `server/cfipre/routes.ts`, `packages/shared-types/src/cfipre.ts` | `evaluateCfipreReadiness()`, `CfipreProvisioningEngine`, `CfipreProvisioningContractV1`, `evaluateActivationGates()`, `CfipreActivationEvidenceBundle`, `/api/v1/cfipre/*` |
| **CFIPRE-AIL (Provisioning Advisor)** | `server/cfipre/ail/cfipreAilService.ts`, `server/cfipre/ail/routes.ts` | `CfipreAiIntelligenceService`, `/api/v1/cfipre/ail/*` |
| **CS-IIME & Execution Governance** | `server/csiime/executionPolicyEngine.ts`, `server/piamVerificationAdapter.ts` | `classifyExecutionOperation()`, `PiamVerificationAdapter` (retains mandatory internal human/PIAM approval gate for all standalone dedicated school infrastructure) |
| **Central AI Gateway & Gemini / Vertex AI** | `server/ai/gatewayService.ts`, `server/ai/geminiProvider.ts`, `server/ai/modelConfig.ts`, `server/ai/impersonatedGeminiCredentials.ts`, `server/ai/capabilityRegistry.ts`, `server/ai/advisorAndAdminService.ts`, `server/ai/routes.ts`, `server/ai/advisorAndAdminRoutes.ts` | `CentralAiGatewayService`, `GoogleGeminiProviderAdapter`, `resolveGeminiRuntimeConfig()`, `AI_CAPABILITY_POLICIES`, `AiAdvisorAndAdminService`, `@google/genai@3.4.0` |
| **Role & Permission Architecture** | `server/authorization/permissions.ts`, `server/authorization/middleware.ts`, `server/authorization/siratAuthService.ts`, `src/db/migrations/008_*`, `034_*`, `052_*` | `PERMISSIONS`, `TENANT_ROLES` (31 canonical school roles), `PLATFORM_ADMIN_ROLE`, `production.permissions`, `production.role_permissions`, PostgreSQL Forced RLS |
| **Billing & Commercial Entitlements** | `server/commercial/commercialPlatformEngine.ts`, `server/ai/authAndEntitlement.ts`, `server/ai/usageMetering.ts` | `CommercialPlatformEngine`, `enforceAiAuthorizationAndEntitlement()`, `PostgresAiGatewayStore` / `InMemoryAiGatewayStore` |
| **Audit Ledger** | `server/serverAuditLedger.ts`, `server/db/postgresAuditRepository.ts` | `serverAuditLedger.logPlatformAction()` |
| **Separated Frontends** | `apps/curriculum-server/src/App.tsx`, `apps/curriculum-flow/src/App.tsx`, `apps/curriculum-flow/src/components/CurriculumFlowSidebar.tsx`, `src/components/SchoolRegistrationWizard.tsx`, `src/components/AiCurriculumAdvisorWorkspace.tsx` | `CurriculumServerApp`, `CurriculumFlowApp`, `FlowNavTab`, `SchoolRegistrationWizard` |
| **Existing Automated Tests** | `server/cfipre/cfipreAcceptance.test.ts`, `server/cfipre/cfipreAil.test.ts`, `server/schoolProvisioning.test.ts`, `server/db/applicationLifecycle.test.ts`, `server/ai/aiGateway.test.ts`, `server/independentDeployment.test.ts` | 100+ unit, integration, separation, and static migration checks |

### Observed AI Identity & IAM State (Inspected — No Production IAM Mutations Performed)

- **Production Vertex AI Chain** (`server/ai/modelConfig.ts`, `server/ai/impersonatedGeminiCredentials.ts`):
  - Source runtime identity: `backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com`
  - Impersonated Gemini identity: `ais-gemini-key-896645ef4fc7445@797788066041.iam.gserviceaccount.com` (via IAM Credentials API short-lived token exchange, zero static keys)
  - Project / Region: `curious-subject-477114-e4` (`797788066041`) / `europe-west1`
  - Explicit deny list: `vertex-express@curious-subject-477114-e4.iam.gserviceaccount.com`, `cs-frontend-runtime@...`, `cf-frontend-runtime@...`, and `curriculum-ci-deployer@...` are explicitly blocked in `DISALLOWED_IMPERSONATION_TARGETS`.
- **Deferred IAM Migration Respected**: SIL reuses `CentralAiGatewayService` and `GoogleGeminiProviderAdapter` exclusively. Zero new GCP service accounts, zero per-school AI credentials, and zero live GCP IAM changes are made.

---

## Phase 2 — Architecture & Integration Plan

### 1. Responsibility Boundaries

| Component | Strict Responsibility |
|---|---|
| **School Intelligence Layer (`server/sil/*`, `SchoolIntelligenceWorkspace.tsx`)** | School-branded, role-aware AI assistant, isolated school knowledge context assembly, school-level settings & naming governance, and non-mutating diagnostics. |
| **Gemini / Vertex AI (`server/ai/geminiProvider.ts`)** | Reasoning, generation, and language understanding via `@google/genai`. Never trusted for RBAC or tenant isolation. |
| **Unified Backend (`server.ts`, `server/ai/gatewayService.ts`, `server/sil/routes.ts`)** | Central AI gateway, authentication, authorization, entitlement/quota enforcement, prompt-injection filtering, and usage metering. |
| **CFIPRE (`server/cfipre/*`, `server/sil/silReadinessVerifier.ts`)** | Authoritative 15-check SIL readiness assessment, mandatory blueprint verification, and activation gating. AI cannot override CFIPRE. |
| **Provisioning Orchestrator (`CfipreProvisioningEngine` + `SchoolProvisioningRepository`)** | Sole provisioning lifecycle authority. Automatically creates and verifies SIL during school provisioning. |
| **CS-IIME & PIAM (`server/csiime/*`, `server/piamVerificationAdapter.ts`)** | Retains mandatory internal human/PIAM approval gates for all standalone dedicated school infrastructure. |
| **Cloud Build (`cloudbuild.yaml`)** | Authoritative build, test, validation, and approved deployment execution plane. |

### 2. Data Model Additions (Additive Forward-Only Migration 088)

Migrations `001–087` remain strictly immutable. New additive migration `src/db/migrations/088_school_intelligence_layer.sql` creates four PostgreSQL Forced-RLS tables with immutable `tenant_id` triggers:

1. `production.school_sil_configurations` — authoritative per-school SIL record (`tenant_id`, `school_id`, `application_instance_id`, immutable `sil_service_identity`, editable `display_name`, `config_version`, `enabled`, `ai_gateway_service_id`, `model_config_ref`, `knowledge_context_ref`, `role_profiles`, `entitlement_config`, `quota_config`, `audit_config`, `preferences`, `readiness_status`, `last_readiness_verified_at`).
2. `production.school_sil_readiness_assessments` — persistent CFIPRE readiness history (`status`, `config_version`, `verified_at`, `passed`, `checks`, `failed_checks`, `warning_checks`, `remediation_instructions`, `correlation_id`).
3. `production.school_sil_audit_events` — metadata-only append-only audit log for SIL creation, display-name updates, role/knowledge/entitlement updates, readiness verification, and administrative/AI metadata (never logs secrets or raw private conversation payloads).
4. `production.school_sil_usage_ledger` — tenant/school-scoped usage tracking (`tenant_id`, `school_id`, `user_id`, `user_role`, `capability`, `model_id`, `prompt_tokens`, `candidates_tokens`, `total_tokens`, `billing_period`).

Also registers template `school_intelligence_layer@1.0.0` in `production.application_templates` and maps permissions (`sil.use`, `sil.config.read`, `sil.config.manage`, `sil.readiness.read`, `sil.audit.read`) to existing `production.roles` without creating duplicate roles.

### 3. Blueprint & CFIPRE Readiness Integration

- `ApplicationBuilderConfigurationV1` (`packages/shared-types/src/apiContracts.ts`) gains mandatory `schoolIntelligenceLayer` blueprint configuration populated automatically by `buildApplicationInstanceConfiguration()` and validated by `validateApplicationInstanceConfiguration()`.
- `SchoolProvisioningRepository.provisionSchool()` automatically initializes the school's SIL record in the same provisioning transaction, verifies readiness, records workflow step `provision_school_intelligence_layer`, and fails closed if SIL setup fails.
- `evaluateSilReadiness()` executes all 15 mandatory CFIPRE readiness checks without requiring unnecessary live Gemini generation requests, returning `NOT_CONFIGURED | CONFIGURING | PENDING_VERIFICATION | READY | DEGRADED | BLOCKED | FAILED`.
- `evaluateCfipreReadiness()` and `evaluateActivationGates()` block overall school readiness/activation whenever mandatory SIL checks fail.

### 4. API Surface

Mounted under Unified Backend (`/api/v1/sil/*` and `/api/v1/cfipre/sil/*`):
- `GET /api/v1/sil/config` — retrieve school SIL configuration, display name, readiness, and role permissions
- `PUT /api/v1/sil/name` — rename school SIL display name (Proprietor / Principal / Tenant Admin / authorized ICT Admin; validated & audited; zero redeploy)
- `PUT /api/v1/sil/settings` — update permitted school-level preferences, optional capabilities, and knowledge sources (rejects platform credential/entitlement/readiness tampering)
- `GET /api/v1/sil/readiness` & `POST /api/v1/sil/readiness/verify` — read and idempotently re-run CFIPRE 15-check SIL verification
- `GET /api/v1/sil/capabilities` — role-adapted capabilities & contextual suggestions for the signed-in user
- `GET /api/v1/sil/usage` — school-scoped AI usage & quota telemetry
- `GET /api/v1/sil/audit` — school-scoped SIL audit trail
- `POST /api/v1/sil/chat` — role-aware text/voice-transcript interaction through Central AI Gateway with pre-LLM tenant & ward isolation
- `POST /api/v1/sil/actions/execute` — Level-3 authorized action execution independently re-verified against backend RBAC and explicit confirmation
- `GET /api/v1/cfipre/sil/readiness/:tenantId` & `POST /api/v1/cfipre/sil/readiness/verify` — CFIPRE control-plane SIL readiness endpoints

### 5. Conflict Avoidance

- **Backward compatibility with `server/schoolProvisioning.test.ts`**: `buildApplicationInstanceConfiguration()` preserves caller-supplied `centralServiceDependencies` arrays verbatim while embedding `schoolIntelligenceLayer` (referencing `central_ai_gateway`) as a mandatory blueprint section, identical to `authenticationFoundation` (SIRAT).
- **Siamese frontend separation (`npm run test:separation`)**: `SchoolIntelligenceWorkspace.tsx` and `src/services/silClient.ts` remain strictly browser-safe (zero server imports, zero AI keys) and integrate cleanly into `apps/curriculum-flow` and `SchoolRegistrationWizard.tsx`.
- **Shell script governance**: Zero modifications to existing `.sh` files or `.github/workflows/*.yml`.
- **Cloud Build readiness**: All new files compile cleanly under `npm run build:all`, `npm run lint`, `npm run lint:eslint`, `npm run test:migrations:static`, and `npm run test:separation`.
