# Curriculum Server — Institutional Legal Verification, School Registration Governance & Deferred Individual Identity Verification (Prembly)

## 1. Fundamental Governance Principle

**Curriculum Server verifies and registers educational institutions, not merely individual proprietors.**

- **Mandatory before institutional onboarding approval & CFIPRE provisioning**:
  1. **Institutional legal identity verification** — Nigerian CAC verification via Prembly (`RC`, `BN`, `IT`) for CAC-registrable entities, or controlled manual compliance verification for government institutions, public educational authorities, and non-Nigerian jurisdictions.
  2. **Separate educational operating authorization verification** — State Ministry of Education, Federal Ministry of Education, State Education Board, or recognized country regulator certificate. **CAC corporate registration NEVER satisfies educational operating authorization**, and **uploading a document NEVER marks it as verified**.
  3. **Verified legal-entity-to-school link** — One canonical legal entity record in `control_plane.legal_entities` may operate multiple schools, campuses, or branches via `control_plane.school_legal_entity_links` without duplicating legal entity records.
  4. **Established institutional governance model & verified representative authority evidence** — Supports `individual_proprietorship`, `corporate_governance`, `board_of_governors`, `incorporated_trustees`, `foundation_or_charitable_governance`, `government_governance`, and `other_recognized_governance`. Registering representatives may be a `proprietor`, `principal`, `headteacher`, `board_chairman`, `board_secretary`, `director`, `trustee`, `authorized_representative`, or `government_authorized_officer`. **No school is required to have an individual proprietor.**

## 2. Authentication & Architectural Boundaries

| Concern | Authoritative System | Prohibited Substitution |
|---|---|---|
| Central Platform Authentication | Firebase Authentication (`server/security/centralFirebaseArchitecture.ts`) & Central IAM | Prembly is NEVER used for login, passwords, SSO, sessions, roles, or memberships |
| School-Instance Authentication | SIRAT (`server/authorization/siratAuthService.ts`) | Prembly never replaces or bypasses SIRAT |
| External Identity & Corporate Verification | Prembly (`server/verification/premblyVerificationAdapter.ts`) behind provider-independent `ExternalVerificationProvider` | No raw Prembly SDK/HTTP calls from frontend or school instances |
| Secrets & Signing Keys | CS-SCME (`server/scme/`) via `PremblyScmeCredentialManager` | No second vault, no hardcoded keys, no secrets in frontend or Git |
| Authoritative Persistence | PostgreSQL (`control_plane.*`, Migration `082`, `FORCE ROW LEVEL SECURITY`) | No Firestore, local JSON, or in-memory-only production store |

## 3. Deferred Individual Identity Verification (6-Calendar-Month Policy)

- **Non-blocking onboarding**: Individual representative KYC (`NIN`, `BVN`, `document_w_face`, `image_comparison`) MUST NOT block institutional registration approval, CFIPRE provisioning, or ordinary school operations.
- **Grace period calculation**: Default **6 calendar months**, configured centrally in `control_plane.institutional_compliance_policies` (`InstitutionalCompliancePolicyService`) and calculated with exact UTC calendar-month arithmetic (`addCalendarMonths`, e.g., Aug 31 + 6 months → Feb 28/29), **starting on the institutional onboarding approval date** (never Firebase signup or draft creation).
- **Per-representative independent lifecycle**: `not_started`, `pending`, `in_progress`, `verified`, `manual_review`, `failed`, `overdue`, `waived_by_authorized_policy`.
- **Automated compliance reminders**: Dispatched at **30 days, 14 days, 7 days before deadline, on deadline, and periodic overdue intervals (default 14 days)**.
- **Overdue enforcement without school disruption**:
  - Marks the representative `overdue` and escalates to the Central IAM compliance queue.
  - Restricts sensitive high-risk administrative actions (`legal_ownership_transfer`, `change_primary_legal_representative`, `high_risk_governance_change`, `sensitive_contractual_financial_authority_change`, `grant_privileged_central_admin`, `institution_authorization_revocation`).
  - Supports audited compliance-admin extensions (`POST /api/v1/platform/central-iam/verification/representatives/:representativeId/extend-kyc`).
  - **Invariants enforced in both PostgreSQL CHECK constraints and policy service**: `restrict_ordinary_school_operations = FALSE` and `auto_shutdown_school_on_overdue_kyc = FALSE`. Active schools are NEVER deleted or shut down when individual KYC becomes overdue.

## 4. Database Schema & Historical Migration Policy

- Historical Migration `056_central_iam_school_ownership_authority.sql` is **untouched**.
- Forward-only, additive, idempotent, Supabase-compatible Migration **`082_institutional_legal_verification_and_prembly_kyc.sql`**:
  - Safely replaces the Migration 056 `active_operational` CHECK constraint on `control_plane.school_ownership_records` to allow institutional activation (`institutional_activation_approved = TRUE`) alongside legacy `local_proprietor_activated = TRUE`.
  - Adds `control_plane.legal_entities`, `control_plane.school_legal_entity_links`, `control_plane.school_educational_authorizations`, `control_plane.institutional_governance_records`, `control_plane.institutional_verification_transactions`, `control_plane.verification_webhook_events`, `control_plane.institutional_compliance_policies`, `control_plane.representative_kyc_reminders`, and append-only `control_plane.institutional_verification_audit_logs` (immutable trigger).
  - Enforces `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY` (`production.is_verified_control_plane_context()`) on every new `control_plane.*` table.
  - Extends `production.school_local_ownership_mirrors` exclusively with non-sensitive booleans (`governance_classification`, `legal_entity_verified`, `educational_authorization_verified`, `institutional_activation_approved`) — **zero raw documents, zero raw NIN/BVN, zero biometrics in school-instance tables**.

## 5. Official Prembly API Integration & CS-SCME Credential Management

- **Verified Prembly Endpoints (`https://api.prembly.com`)**:
  - CAC Advance: `POST /api/v1/verification/api/cac_advance/` (`rc_number`, `company_type`: `RC` | `BN` | `IT`)
  - CAC Basic: `POST /api/v1/verification/cac/` (`rc_number`, `company_name`, `company_type`, `service_type: "cac"`)
  - Nigerian NIN: `POST /api/v1/verification/nin/` (`number`)
  - Nigerian BVN: `POST /api/v1/verification/bvn/` (`number`)
  - Document with Face: `POST /api/v1/verification/api/document_w_face/`
  - Face Comparison: `POST /api/v1/verification/api/image_comparison/`
- **Authentication**: `X-API-Key` header (plus optional `app-id` header) resolved exclusively server-side from CS-SCME (`prembly_api_key_<env>` and `prembly_webhook_secret_<env>`, scoped to `unified-backend`).
- **Webhook Verification (`POST /api/v1/webhooks/prembly/verification`)**:
  - Verifies `X-Prembly-Signature` via HMAC-SHA256 + `crypto.timingSafeEqual` over `req.rawBody`.
  - Enforces configurable replay window (`PREMBLY_WEBHOOK_REPLAY_WINDOW_SECONDS`, default 300s).
  - Enforces idempotency via unique `(provider, provider_event_id)` in `control_plane.verification_webhook_events`.
  - Enforces monotonic `provider_event_timestamp` so stale callbacks can never downgrade a newer verification outcome.
- **Unsupported Jurisdictions / ID Types**: Explicitly return `manual_verification_required` (never fabricated success).

## 6. Multi-Country Design

`server/verification/jurisdictionRegistry.ts` configures Nigeria (`NG`) first (CAC + State/Federal Ministry of Education + NIN/BVN) and includes extensible country definitions (`GH`, `KE`, `GB`, `US`, and generic fallback) so additional countries require configuration rather than core rewrites.

## 7. Operational Readiness & External Configuration Still Required

The code, PostgreSQL Migration `082`, CS-SCME integration, CFIPRE/Central IAM integration, UI extensions, and automated test suite are implemented and verified against mocked Prembly responses. **Prembly is NOT yet live-verified in this environment.** Before enabling live Prembly checks in staging or production, operators must:

1. Apply PostgreSQL Migration `082` (`npm run db:migrate`) against the target Supabase/PostgreSQL database.
2. Register `prembly_api_key_<env>` and `prembly_webhook_secret_<env>` inside CS-SCME for `DEVELOPMENT` / `STAGING` / `PRODUCTION` (and optional `PREMBLY_APP_ID` if required by the Prembly account).
3. Configure Prembly's webhook destination to `https://<unified-backend-host>/api/v1/webhooks/prembly/verification`.
4. Execute an end-to-end verification test against Prembly sandbox/production and only then set `PREMBLY_LIVE_VERIFIED=true`.
