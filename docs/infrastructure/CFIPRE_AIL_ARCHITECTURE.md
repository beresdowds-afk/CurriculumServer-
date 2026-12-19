# CFIPRE-AIL — Vertex AI School Provisioning Intelligence Layer Architecture

> **Status**: Implementation Architecture Specification (Phase 1 Audit + Phase 2 Design)
> **Scope**: Non-destructive extension of Curriculum Server's existing CFIPRE, Provisioning Orchestrator, Commercial Platform Engine, CS-IIME, and Central AI Gateway.
> **Governing Rule**: CFIPRE-AIL is an **intelligence, conversational guidance, and decision-support layer** — it never replaces CFIPRE, the Provisioning Orchestrator, the Billing Engine, Central IAM, PIAM, or CS-IIME.

---

## 1. Phase 1 — Existing Architecture Audit & Component Responsibility Map

| Existing Component | Authoritative Location | Authoritative Responsibility | CFIPRE-AIL Integration Mode |
| --- | --- | --- | --- |
| **CFIPRE Readiness & Feature Manifest** | `server/cfipre/canonical15FeatureManifest.ts`, `server/cfipre/readinessAndConfigService.ts` | Canonical F0 (`school_instance_iam`) + F1–F15 business inventory, F15 child capabilities, transitive dependency resolution, template/migration/shared-service readiness evidence, IIAPE delegation, secret-free config generation. | Called read-only for feature discovery, dependency resolution, and authoritative readiness gating. Gemini cannot override blockers. |
| **CFIPRE Provisioning Engine** | `server/cfipre/provisioningEngine.ts` | Immutable SHA-256 provisioning contract generation (`cfipre-contract/v1`), PIAM verification & one-time approval consumption, activation verification gates (`evaluateActivationGates`), CS-IIME execution path classification. | Invoked only after CFIPRE readiness passes, explicit customer billing approval is recorded, and (for dedicated/privileged targets) internal human/PIAM approval is verified. |
| **Provisioning Orchestrator** | `server/features/provisioningOrchestrator.ts` | Sole provisioning lifecycle coordinator (`DISCOVER → SELECT → COMPATIBILITY_CHECK → VALIDATE → PLAN → APPROVAL → PROVISION → MIGRATE → CONFIGURE → VERIFY → ACTIVATE`). | Sole execution handoff target (no second orchestrator is introduced). |
| **Feature Compatibility Engine** | `server/features/featureIntelligenceCompatibilityEngine.ts` | SemVer compatibility, circular dependency/conflict checks, 8-state readiness classification, deterministic CS-IIME infrastructure requirements manifest. | Used alongside CFIPRE readiness to validate feature/application compositions. |
| **Commercial Platform Engine (Billing)** | `server/commercial/commercialPlatformEngine.ts`, `server/commercial/defaultDraftPriceBook.ts` | Sole authoritative price book (`NG-2026.*`), deterministic quote calculation (`calculateQuote`), multi-suite/annual discounts, student capacity tiers, infrastructure hosting rates, one-time setup services, VAT/WHT tax policy, and underlying provider cost estimates (`estimatedProviderCostNgn`). | Sole financial & OPEX calculation authority. CFIPRE-AIL never invents prices and fails closed when authoritative pricing is missing/incomplete. |
| **IIAPE Architecture Sizing** | `src/services/iiapEngineService.ts` | Shared Supabase RLS vs. Dedicated Cloud Run / Cloud SQL / Dedicated GCP Project sizing & resource envelopes (`cpu`, `memory`, `connectionBudget`, `storageStrategy`). | Delegated through CFIPRE (`evaluateArchitectureWithIIAPE`) to compare shared vs. dedicated topologies. |
| **CS-IIME Execution & Capacity** | `server/csiime/executionEngine.ts`, `server/csiime/executionPolicyEngine.ts`, `server/csiime/capacityAndPlacementEngine.ts` | Two-path execution classification (`DIRECT_SHARED_EXECUTION` vs. `GITHUB_GOVERNED_EXECUTION`), capacity/availability boundaries, Cloud Build governed execution, independent verification. | Queried for execution path classification and infrastructure availability constraints; never bypassed. |
| **Central AI Gateway & Vertex AI Provider** | `server/ai/geminiProvider.ts`, `server/ai/modelConfig.ts`, `server/ai/impersonatedGeminiCredentials.ts` | Server-side `@google/genai` transport enforcing `vertex_ai_impersonated` (`AI_IMPERSONATED_SERVICE_ACCOUNT`) in production with circuit breaking, timeout, and allowlisted Gemini models (`gemini-4-hydrogen`, `gemini-3.1-flash-lite`). | Reused directly by `geminiIntelligenceAdapter.ts`; zero credentials or API keys exposed to browsers. |
| **Central IAM & Authorization** | `server/authorization/middleware.ts`, `server/onboarding/customerAuthAndOnboardingService.ts` | Verified customer/tenant/platform authentication, tenant/school scoping, untrusted header stripping, RBAC. | Enforced on all `/api/v1/cfipre/ail/*` routes; cross-school access denied fail-closed (`403`). |
| **Tamper-Evident Audit Ledger** | `server/serverAuditLedger.ts` | Append-only cryptographic audit chain for governance and security events. | Receives structured audit records for every CFIPRE-AIL recommendation, security block, approval, invalidation, and submission. |
| **Customer Onboarding UI** | `src/components/SchoolRegistrationWizard.tsx`, `apps/curriculum-server/src/App.tsx`, `apps/curriculum-flow/src/App.tsx` | Unified school onboarding workflow mounted in both Curriculum Server and Curriculum Flow while preserving Siamese frontend separation. | Extended with a toggleable **AI Provisioning Assistant (Text & Voice)** experience (`CfipreProvisioningAssistant.tsx`) inside `SchoolRegistrationWizard`. |

---

## 2. Phase 2 — CFIPRE-AIL Component Architecture

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│  Customer Browser (Curriculum Server / Curriculum Flow Onboarding UI)        │
│  ┌────────────────────────────────────────────────────────────────────────┐  │
│  │ CfipreProvisioningAssistant (Text Chat + Browser SpeechRecognition/TTS)│  │
│  │  • Natural-language text & voice transcript capture (NEVER approves!)  │  │
│  │  • Option comparison cards (Shared vs Dedicated, OPEX, Upgrade Path)   │  │
│  │  • Explicit Customer Billing Approval Card (Approve / Change / Decline)│  │
│  │  • Real-time Provisioning Tracker & Failure Diagnosis Guidance         │  │
│  └───────────────────────────────────┬────────────────────────────────────┘  │
└──────────────────────────────────────┼───────────────────────────────────────┘
                                       │ Authenticated HTTPS (Bearer / Cookie)
                                       ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│  Express API Layer: /api/v1/cfipre/ail/*  (server/cfipre/ail/routes.ts)      │
│   • Central IAM / Tenant / Platform Auth verification                        │
│   • Strict session ownership & tenant/school isolation (403 on mismatch)     │
└──────────────────────────────────────┬───────────────────────────────────────┘
                                       ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│  CFIPRE-AIL Modular Backend (server/cfipre/ail/)                             │
│  1. promptSecurityAndExtraction.ts — Injection guard + strict JSON schemas   │
│  2. geminiIntelligenceAdapter.ts   — Vertex AI / Gemini (@google/genai)      │
│  3. billingAndOpexAdvisor.ts       — Authoritative CommercialPlatformEngine  │
│  4. cfipreAilService.ts            — Session, validation, dual-approval,     │
│                                      orchestrator handoff & diagnostics      │
└───────┬───────────────────────┬──────────────────────────┬───────────────────┘
        │                       │                          │
        ▼                       ▼                          ▼
┌───────────────────┐  ┌───────────────────────┐  ┌────────────────────────────┐
│ CFIPRE Engine &   │  │ CommercialPlatform    │  │ Existing Provisioning      │
│ Compatibility     │  │ Engine (Authoritative │  │ Orchestrator + CS-IIME +   │
│ Readiness + IIAPE │  │ Price Book & Taxes)   │  │ PIAM + Verification + Audit│
└───────────────────┘  └───────────────────────┘  └────────────────────────────┘
```

---

## 3. End-to-End Lifecycle & Data Flow

1. **Session Start (`POST /api/v1/cfipre/ail/sessions`)**: Authenticated customer/tenant/admin creates a tenant-bound session (`ownerCustomerId`, `tenantId`, `schoolId`) with optional entitlement & infrastructure availability context.
2. **Conversational Turn (`POST /api/v1/cfipre/ail/sessions/:sessionId/messages`)**:
   - Accepts `inputMode: 'text' | 'voice'` and natural-language message/transcript.
   - **Step A — Prompt Security Guard**: Rejects policy-override, billing-bypass, IAM-elevation, cross-tenant exfiltration, or secret-extraction attempts immediately and writes a security audit record.
   - **Step B — Structured Requirement Extraction**: Uses Gemini (via `GoogleGeminiProviderAdapter` / Vertex AI) with strict JSON schema validation + deterministic canonical fallback parser to extract structured `ExtractedSchoolRequirements` (school profile, student/staff counts, suites, canonical F0–F15 features, F15 logistics sub-capabilities, deployment preference, custom domain, billing schedule, budget sensitivity).
   - **Step C — Catalog, Entitlement & CFIPRE Readiness Evaluation**: Resolves canonical features via `resolveCfipreComposition`, checks customer entitlement ceilings, verifies regional & infrastructure availability, and runs authoritative `evaluateCfipreReadiness`.
   - **Step D — Authoritative Financial & OPEX Comparison**: Evaluates viable options (e.g., Shared Multi-Tenant vs. Dedicated Cloud Run + Cloud SQL vs. Dedicated GCP Project) exclusively via `CommercialPlatformEngine.calculateQuote()` + active price book items. Separates subscription revenue, internal underlying infrastructure expenditure, customer-billable monthly/annualized OPEX, one-time setup charges, and configured VAT. Refuses approval if authoritative pricing is incomplete.
   - **Step E — Material Change Invalidation**: Computes a deterministic SHA-256 `approvalSnapshotHash` over the configuration, option, and quote. If a prior customer billing approval existed and the hash changed, the prior approval is automatically marked `invalidated_by_change`.
   - **Step F — Conversational Response**: Returns clear plain-language explanation, clarifying questions (if any), option comparison matrix, and explicit reminder when voice input mentions approval that approval requires authenticated button confirmation.
3. **Option Selection (`POST /api/v1/cfipre/ail/sessions/:sessionId/select-option`)**: Allows customer to switch between evaluated options (e.g., choosing a lower-cost shared option over dedicated) while recalculating authoritative OPEX and invalidating stale approvals.
4. **Explicit Customer Billing Approval (`POST /api/v1/cfipre/ail/sessions/:sessionId/approval`)**:
   - Strictly rejects non-interactive/voice-only approval attempts (`interactionChannel` must be `'authenticated_ui_action'`).
   - Requires `expectedSnapshotHash` matching the current valid recommendation + complete authoritative pricing + passing CFIPRE readiness + satisfied entitlements.
   - Decisions:
     - `APPROVE_AND_PROCEED`: Records immutable approval snapshot (`approvedBy`, `approvedAt`, `approvalSnapshotHash`, `priceBookVersionId`, `grossTotalNgn`).
     - `REQUEST_CONFIGURATION_CHANGES`: Moves session back to `REVISION_REQUESTED` without initiating provisioning.
     - `DECLINE`: Terminates provisioning intent cleanly (`DECLINED`) with zero infrastructure execution.
5. **Provisioning Submission & Dual-Approval Separation (`POST /api/v1/cfipre/ail/sessions/:sessionId/submit`)**:
   - Verifies explicit customer billing approval is current and valid for the exact `approvalSnapshotHash`.
   - Generates immutable CFIPRE contract (`CfipreProvisioningEngine.generateProvisioningContract`).
   - **Dual-Approval Gate**:
     - **Shared infrastructure (`shared_application_infrastructure`)** with zero PIAM operations: proceeds automatically to authorized provisioning execution (`CfipreProvisioningEngine.submitProvisioningExecution` + optional `FeatureProvisioningOrchestrator` dispatch).
     - **Standalone dedicated infrastructure (`dedicated_cloud_run_service` or `dedicated_gcp_project`)** or any PIAM-gated operation: ALWAYS transitions to `AWAITING_INTERNAL_HUMAN_APPROVAL` and blocks execution until an independent internal human/PIAM approval is recorded (`POST /api/v1/cfipre/ail/sessions/:sessionId/internal-approval`, platform admin only). Customer billing approval NEVER substitutes for internal human approval.
6. **Execution Monitoring & Failure Diagnosis (`GET /api/v1/cfipre/ail/sessions/:sessionId/status`, `POST /api/v1/cfipre/ail/sessions/:sessionId/diagnose`)**:
   - Read-only progress tracking across contract verification, DB/storage/migration verification, SIRAT F0 auth, Central IAM ownership, and feature acceptance.
   - Failed execution or failed verification strictly keeps `activated: false` (`PROVISIONING_FAILED` or `VERIFICATION_FAILED`).
   - Failure diagnosis invokes Gemini (or deterministic CFIPRE blocker analyzer if AI transport is offline) to explain root cause and propose safe corrective options — never self-mutating cloud resources.

---

## 4. API Contracts (`/api/v1/cfipre/ail/*`)

| Method & Endpoint | Auth Scope | Purpose |
| --- | --- | --- |
| `GET /api/v1/cfipre/ail/catalog` | Authenticated caller | Returns real CFIPRE applications, canonical F0–F15 features, 5 commercial suites (failing closed with `null` prices when no published price book is active), infrastructure tiers, and availability metadata. |
| `POST /api/v1/cfipre/ail/sessions` | Authenticated caller | Starts a tenant-isolated & owner-bound CFIPRE-AIL provisioning session persisted in `control_plane.durable_engine_states`. |
| `GET /api/v1/cfipre/ail/sessions/:sessionId` | Session owner or platform admin | Returns full session state, conversation history, active options (including `resolvedFeatures`, `autoAddedDependencies`, and `infrastructureSpecs`), itemized OPEX & billing conditions, approval state, and provisioning status (`403` on cross-school mismatch). |
| `POST /api/v1/cfipre/ail/sessions/:sessionId/messages` | Session owner or platform admin | Processes text or voice-transcript customer turn with prompt-injection screening, requirement extraction, CFIPRE validation, and authoritative OPEX quotation. |
| `POST /api/v1/cfipre/ail/sessions/:sessionId/select-option` | Session owner or platform admin | Selects one of the evaluated infrastructure options and refreshes snapshot hash. |
| `POST /api/v1/cfipre/ail/sessions/:sessionId/approval` | Session owner (explicit UI action) | Records explicit `APPROVE_AND_PROCEED`, `REQUEST_CONFIGURATION_CHANGES`, or `DECLINE` against `expectedSnapshotHash`. |
| `POST /api/v1/cfipre/ail/sessions/:sessionId/submit` | Session owner or platform admin | Creates immutable CFIPRE contract, delegates lifecycle coordination to the existing `FeatureProvisioningOrchestrator` via `orchestratorHook` in `server.ts`, and either enters `AWAITING_INTERNAL_HUMAN_APPROVAL` (dedicated) or executes authorized shared provisioning. |
| `POST /api/v1/cfipre/ail/sessions/:sessionId/internal-approval` | Platform admin only (`super_admin`) | Hydrates persisted customer session cleanly via parameterized control-plane lookup and records independent internal human / PIAM approval (or rejection) for dedicated standalone infrastructure. |
| `GET /api/v1/cfipre/ail/sessions/:sessionId/status` | Session owner or platform admin | Returns read-only provisioning step progress, verification gates, activation status, and first-admin handover info. |
| `POST /api/v1/cfipre/ail/sessions/:sessionId/diagnose` | Session owner or platform admin | Produces structured failure diagnosis (`failureNature`, `affectedStages`, root causes, and safe corrective recommendations) and persists diagnostics without mutating infrastructure. |

---

## 5. Deployment Readiness Alignment (GitHub → Cloud Build)

- **Zero Direct Mutations**: CFIPRE-AIL executes entirely inside the existing `unified-backend` Express server (`server.ts`) and shared frontend bundles (`curriculum-server`, `curriculum-flow`).
- **IAM & Secrets**: Reuses existing `AI_IMPERSONATED_SERVICE_ACCOUNT` Vertex AI impersonation (`server/ai/impersonatedGeminiCredentials.ts`) in production; no new secrets, no new GCP service accounts, and no browser-exposed API keys are introduced.
- **Cloud Build Alignment**: Covered automatically by existing `deploy/cloud-build/unified-backend.cloudbuild.yaml`, `deploy/cloud-build/curriculum-server.cloudbuild.yaml`, and `deploy/cloud-build/curriculum-flow.cloudbuild.yaml` pipelines.

