# Independent Reusable School Features Architecture

This document describes the architecture, lifecycle governance, tenant isolation model, and external integration boundaries for the five independently provisionable, reusable school features shared across **Curriculum Server** (platform control plane) and **Curriculum Flow** (school application instances).

---

## 1. Five Strictly Decoupled Reusable Features

Every feature is registered in `/src/data/reusableFeatureCatalog.ts` with zero forced bundling (`independentFrom` enforces standalone provisioning). In particular, **`adaptive_remedial_engine` and `secure_cbt_lockdown` are strictly decoupled** so schools can adopt either, both, or neither independently without replacing legacy blocked prototypes.

| Feature ID | Template File | Backend Module(s) | Migration(s) | Capability ID(s) | Frontend Workspace |
|---|---|---|---|---|---|
| `adaptive_remedial_engine` | `src/data/adaptiveRemedialFeatureTemplate.ts` | `server/remedial/{remedialService,routes}.ts` | `041`, `042` | `adaptive_remedial_engine` | `src/components/AdaptiveRemedialEngineWorkspace.tsx` |
| `ai_curriculum_advisor` | `src/data/aiCurriculumAdvisorFeatureTemplate.ts` | `server/ai/{advisorAndAdminService,advisorAndAdminRoutes}.ts` | `017`, `019`, `022`, `041`, `043` | `ai_curriculum_advisor`, `ai_gateway_platform_admin` | `src/components/AiCurriculumAdvisorWorkspace.tsx`, `src/components/PlatformAiAdminTab.tsx` |
| `secure_cbt_lockdown` | `src/data/secureCbtLockdownFeatureTemplate.ts` | `server/cbt/{cbtLockdownService,routes}.ts` | `041`, `044` | `secure_cbt_lockdown` | `src/components/SecureCbtLockdownWorkspace.tsx` |
| `bursary_psp_multi_split` | `src/data/bursaryMultiSplitFeatureTemplate.ts` | `server/bursary/{pspPaymentAdapters,bursaryService,routes}.ts` | `029`, `030`, `036`, `037`, `041`, `045` | `bursary_psp_multi_split`, `bursary_psp_webhooks` | `src/components/BursaryMultiSplitWorkspace.tsx` |
| `parent_ward_security_hub` | `src/data/parentWardSecurityFeatureTemplate.ts` | `server/parentWard/{parentWardService,routes}.ts` | `009`, `011`, `034`, `041`, `046` | `parent_ward_security_hub` | `src/components/ParentWardSecurityWorkspace.tsx` |

Feature lifecycle administration is provided centrally via `server/features/{featureLifecycleService,routes}.ts` (`reusable_features_lifecycle`) and surfaced across:
- **Curriculum Server**: Provisioning wizard (`ProvisionSchoolModal.tsx`), tenant feature management (`TenantFeaturesModal.tsx`), `ApplicationRegistryPortal.tsx`, `InstanceLifecycleCenter.tsx`, and `PlatformAiAdminTab.tsx`.
- **Curriculum Flow**: `PrincipalFeatureGovernanceTab.tsx` and dedicated feature workspaces wrapped in `ReusableFeatureGateBanner.tsx`.

---

## 2. Authoritative 9-State Feature Lifecycle

Feature enablement and entitlement are persisted per `(tenant_id, application_instance_id, feature_id)` in `production.instance_feature_states` with an immutable append-only transition log in `production.instance_feature_events` (protected by `production.reject_feature_immutable_mutation()` triggers).

```
available ──(install)──▶ installed ──(configure)──▶ configured ──(entitle)──▶ entitled ──(enable)──▶ enabled
                                                                                                         │
                                                    ┌────────────────────────┬───────────────────────────┤
                                                    ▼                        ▼                           ▼
                                               operational               degraded                    suspended
                                                    │                        │                           │
                                                    └────────────(disable / deprovision)─────────────────┴──▶ disabled
```

Key invariants enforced in `FeatureLifecycleService`:
1. **No Phantom Activation**: Runtime routes under `/api/v1/remedial/*`, `/api/v1/ai-advisor/*`, `/api/v1/cbt/*`, `/api/v1/bursary/*`, and `/api/v1/parent-ward/*` pass through `reusableFeatureEntitlementGuard(featureId)`. Only instances in `entitled`/`enabled`/`operational`/`degraded` (with `entitled = true` and `enabled = true`) are admitted; `suspended` and `disabled` fail closed (`403`).
2. **Retention on Deprovision**: Executing `deprovision` or `disable` transitions the feature to `disabled` (`enabled = false`) while preserving tenant domain records under `retention_policy_on_disable = 'preserve_tenant_data_read_locked'` — zero destructive drops.
3. **Readiness Evaluation**: `evaluateInstanceFeatureReadiness` inspects live capability registration (`productionCapabilityRegistry.ts`), discovered SQL migrations (`041`–`046`), server secret/provider environment availability, and surfaces honest `operational` vs `degraded` state plus limitations.

---

## 3. PostgreSQL Forced-RLS Schema Summary (`041`–`046`)

Every tenant-owned table enforces `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` scoped by `tenant_id::text = production.current_tenant_id() OR production.is_verified_control_plane_context()`:

- **041 (`reusable_features_registry_and_lifecycle.sql`)**: `production.instance_feature_states`, `production.instance_feature_events`
- **042 (`adaptive_remedial_engine.sql`)**: `production.remedial_mastery_policies`, `production.remedial_student_evidence`, `production.remedial_learning_gaps`, `production.remedial_interventions`, `production.remedial_assignments`, `production.remedial_reassessments`, `production.remedial_mastery_overrides`
- **043 (`ai_curriculum_advisor_governance.sql`)**: `production.school_ai_configurations`, `control_plane.ai_platform_provider_configs`
- **044 (`secure_cbt_lockdown.sql`)**: `production.cbt_exams`, `production.cbt_exam_approvals`, `production.cbt_exam_variants`, `production.cbt_exam_eligibility`, `production.cbt_candidate_sessions` (single active session unique index), `production.cbt_candidate_answers`, `production.cbt_submissions` (idempotency unique index), `production.cbt_lockdown_incidents`, `production.cbt_invigilator_actions`, `production.cbt_marking_records`, `production.cbt_result_publications`
- **045 (`bursary_psp_multi_split.sql`)**: `school_finance.fee_schedules`, `school_finance.installment_plans`, `school_finance.student_invoices`, `school_finance.invoice_line_items`, `school_finance.fee_adjustments`, `school_finance.allocation_rules`, `school_finance.allocation_rule_approvals` (proprietor maker-checker), `school_finance.psp_transactions`, `school_finance.psp_split_distributions` (basis points total `= 10000`), `school_finance.webhook_events`, `school_finance.webhook_dead_letters`, `school_finance.ledger_journals`, `school_finance.ledger_entries` (balanced `SUM(debit) = SUM(credit)` trigger), `school_finance.settlement_reconciliations`, `school_finance.refunds_and_reversals`, `school_finance.official_receipts`
- **046 (`parent_ward_security_hub.sql`)**: `production.guardian_identity_bindings`, `production.guardian_ward_permissions` (9 granular permissions), `production.guardian_authorized_pickups`, `production.pickup_emergency_releases` (integrated with `production.pickup_passes` and `production.gate_scan_events` from `011`)

---

## 4. Fail-Closed Security & Honest Dependency Disclosure

1. **AI Gateway & Zero Browser Secrets**:
   - Browser clients never hold `GEMINI_API_KEY` or provider credentials.
   - Both `adaptive_remedial_engine` (AI intervention drafting) and `ai_curriculum_advisor` (lesson/scheme assist & student policy tutor) invoke the server-side `CentralAiGatewayService` with `@google/genai` configured via `GEMINI_API_KEY` / ADC. When unconfigured, the gateway fails closed (`503`) rather than fabricating placeholder AI prose.
   - `ai_curriculum_advisor` enforces school-level monthly token budgets (`429 QUOTA_EXCEEDED`), soft-cap warnings, and verified guardian consent for minor tutoring.
2. **Bursary PSP Adapters & Split Honesty**:
   - **Paystack** (`PAYSTACK_SECRET_KEY`) and **Flutterwave** (`FLUTTERWAVE_SECRET_KEY`, `FLUTTERWAVE_WEBHOOK_HASH`) support native external split groups / subaccount payloads on payment initialization.
   - **OPay** (`OPAY_MERCHANT_ID`, `OPAY_PUBLIC_KEY`, `OPAY_SECRET_KEY`) does **not** expose a general-purpose Paystack-style multi-beneficiary external split array on a single standard checkout API request; initializing an OPay payment with external multi-beneficiary split enabled fails closed with `422 OPAY_EXTERNAL_SPLIT_UNSUPPORTED`, directing operators either to switch to Paystack/Flutterwave or configure an approved internal allocation-ledger / post-settlement disbursement rule.
   - All webhooks verify HMAC-SHA256 / secret-hash signatures with timing-safe comparison (`401` on invalid signature), suppress duplicate deliveries idempotently, and capture unknown transaction references into `school_finance.webhook_dead_letters` for operator inspection and retry.
3. **CBT Lockdown Browser vs Managed OS Kiosk**:
   - Web client enforcement monitors fullscreen exit, visibility/blur changes, clipboard/context-menu events, and heartbeat telemetry with server-timed sessions and autosave.
   - Kernel/OS-level process blocking requires a school-enrolled managed device profile (`os_kiosk_managed`, e.g., ChromeOS Managed Guest / Safe Exam Browser / Windows Assigned Access); browser-only sessions are explicitly labeled `browser_standard` and cannot claim OS-level process lockdown.
4. **Parent-Ward Security Hub & CMAG Alerts**:
   - Verified IAM guardian identity bindings prevent cross-ward IDOR (`403`) and redact medical/financial fields according to each guardian's 9-permission record.
   - Pickup passes hash 6-digit PINs with Node `crypto.scryptSync` + per-pass salts, enforce brute-force lockout (`423`), and consume passes atomically at the gate (`409` on replay).
   - Gate-release and emergency-override alerts dispatch through CMAG when messaging provider secrets are configured and degrade honestly with audit logging when CMAG delivery is unconfigured.

---

## 5. Verification Boundary

- **Verified via automated test suites**: Catalog decoupling, 9-state lifecycle state machine & transition validation, mock RLS-isolated service flows for all 5 domains, deterministic 10,000 bps split & balanced double-entry ledger math, OPay external-split `422` guard, HMAC webhook verification/idempotency, scrypt-PIN gate pass atomic redemption & lockout, SSR rendering of all 5 feature workspaces + admin UI, TypeScript compilation, and Vite/Express production bundles.
- **Requires live runtime environment configuration**: `server/features/reusableFeatures.integration.test.ts` runs real PostgreSQL Forced-RLS assertions against migrations `041`–`046` when `TEST_DATABASE_URL` / `DATABASE_URL` and `DATABASE_TEST_DISPOSABLE=1` are provided (cleanly skipped otherwise). Live Gemini inference and live PSP checkout/webhook callbacks require configured server environment secrets (`GEMINI_API_KEY`, `PAYSTACK_SECRET_KEY`, `FLUTTERWAVE_SECRET_KEY`, `FLUTTERWAVE_WEBHOOK_HASH`, `OPAY_*`).
