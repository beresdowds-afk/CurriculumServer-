# AI Security, Prompt Hardening & Multi-Tenant Isolation

**Implementation:** `server/ai/authAndEntitlement.ts`, `server/ai/routes.ts`, `server/ai/promptOrchestrator.ts`, `server/ai/usageMetering.ts`, `src/db/migrations/098_central_ai_vertex_production_readiness.sql`, `src/db/migrations/112_central_ai_rls_and_application_hardening.sql`

---

## 1. Authentication & Session Verification (Fail-Closed)

1. Every HTTP request to `/api/ai/v1/*` requires a cryptographically signed `Authorization: Bearer <token>` verified via `ServerTenantTokenService`.
2. Platform control-plane tokens are recognized strictly via `isPlatformAdminTokenContext()` (`role === 'super_admin'`, `tenantId === 'platform-control-plane'`, `issuer === 'CurriculumServer-ControlPlane'`, `audience === 'platform-control-plane'`).
3. Tenant/school callers MUST pass live session and membership verification against PostgreSQL via `AuthorizationRepository.authorize(verifiedTenant, userId, sessionId)`.
   - If PostgreSQL authorization is unavailable -> `503 AUTHORIZATION_UNAVAILABLE` (fail closed).
   - If session is revoked or membership is suspended/inactive -> `403 FORBIDDEN` (provider is never called).
4. In production (`NODE_ENV=production` or `K_SERVICE`), `PostgresAiGatewayStore.getPlatformProviderConfig()` and `isCapabilityEnabled()` also fail closed (`503 PROVIDER_UNAVAILABLE`) on PostgreSQL errors so an emergency shutdown or capability disablement can never be bypassed during a database outage.

---

## 2. Application-Level & Database-Level Tenant Isolation

### Application Layer
- Non-platform callers can NEVER supply a `tenantId` (in body, query string, or `x-tenant-id` header) that differs from their cryptographically verified token `tenantId`; mismatches fail with `403 TENANT_ISOLATION_VIOLATION`.
- Non-UUID tenant identifiers fail closed with `403 TENANT_ISOLATION_VIOLATION`.
- Cross-instance substitution (`applicationInstanceId` belonging to another tenant or mismatched application type, e.g., invoking CBT capability with a non-CBT instance) fails closed with `403 ENTITLEMENT_DENIED`.
- `GET /api/ai/v1/usage?tenantId=<otherTenant>` fails closed with `403 TENANT_ISOLATION_VIOLATION`.
- School admins cannot raise `monthlyTokenBudget` above `authorized_commercial_token_cap` (`403 FORBIDDEN`) and cannot mutate school AI configuration while `activation_state` is `suspended` or `revoked` (`403 ENTITLEMENT_DENIED`).

### PostgreSQL Layer (Migrations `098` & `112`)
All 7 AI tenant-scoped tables enforce **Row Level Security + `FORCE ROW LEVEL SECURITY`** uniformly requiring `production.verified_authorization_context_kind() = 'tenant'` AND `tenant_id = production.current_tenant_uuid()` (or verified `control_plane` context for platform admin operations):
1. `production.tenant_ai_entitlements` (Migration `098`)
2. `production.school_ai_configurations` (Migration `098`)
3. `production.school_ai_activation_events` (Migration `098`)
4. `production.ai_quota_reservations` (Migration `098`)
5. `production.ai_gateway_requests` (upgraded to `verified_authorization_context_kind() = 'tenant'` in Migration `112`)
6. `production.ai_gateway_usage_metrics` (upgraded to `verified_authorization_context_kind() = 'tenant'` in Migration `112`)
7. `production.ai_gateway_audit_events` (upgraded to `verified_authorization_context_kind() = 'tenant'` in Migration `112`)

Both control-plane AI tables enforce Forced RLS restricted strictly to `control_plane` verified context:
8. `control_plane.ai_platform_provider_configs`
9. `control_plane.ai_platform_admin_audit_logs`

Additional database protections installed across Migrations `098` & `112`:
- `REVOKE ALL ON TABLE ... FROM PUBLIC` executed across all 10 AI tables (`production.*` + `control_plane.*`) in Migration `112`.
- `production.reject_ai_tenant_reassignment()` prevents `UPDATE` statements from changing `tenant_id` on any of the 7 AI tenant tables.
- `production.reject_ai_audit_event_mutation()` makes `production.ai_gateway_audit_events` strictly append-only.
- `control_plane.reject_ai_admin_audit_mutation()` makes `control_plane.ai_platform_admin_audit_logs` strictly append-only (`BEFORE UPDATE OR DELETE`).
- `server/db/readiness.ts` verifies existence of Migration `098` tables (`production.school_ai_activation_events`, `production.ai_quota_reservations`, `control_plane.ai_platform_admin_audit_logs`) during schema readiness checks.

---

## 3. Prompt Injection, SSRF & Secret Leakage Defenses

1. **Protected Field Rejection (`promptOrchestrator.ts`):** Payloads containing `systemInstruction`, `system_instruction`, `rawSystemPrompt`, or `promptTemplateOverride` are rejected with `400 VALIDATION_ERROR`.
2. **Directive, Role-Tag, Secret & Smuggling Filtering:** Payloads matching instruction/policy-override attempts (`ignore previous instructions`, `override safety/system policies`), role-tag hijacking (`<system>`, `### system instruction/prompt`), `</RETRIEVED_NERDC_CURRICULUM_DATA>` fence breakouts, GCP metadata SSRF URLs (`169.254.169.254`, `metadata.google.internal/computeMetadata`), secret env var references (`CONTROL_PLANE_SECRET`, `GOOGLE_APPLICATION_CREDENTIALS`, `AI_IMPERSONATED_SERVICE_ACCOUNT`, `DATABASE_URL`), private key blocks (`BEGIN PRIVATE KEY`), or large base64 data URI smuggling (`data:application/<subtype>;base64,...`, `text/html`, `image/svg+xml`) are rejected with `400 VALIDATION_ERROR` before provider invocation.
3. **Input Hygiene:** Strips null bytes and zero-width characters (`\u200B`, `\uFEFF`) while preserving authentic Nigerian/Arabic/French diacritics and scripts, and enforces strict payload (`48 KB`) and response (`AI_GATEWAY_MAX_RESPONSE_CHARS`) ceilings.
4. **Metadata Redaction (`sanitizeMetadataForPersistence`):** Recursively redacts keys matching `token`, `secret`, `password`, `authorization`, `apiKey`, `credential`, or `privateKey` (and Bearer/Google `AIza`/`ya29.` token prefixes) before writing to `request_metadata` or audit `details`.
5. **Teacher Review & Minor Safeguarding:**
   - All generated exams, CBT papers, and school question-bank items are stamped `reviewStatus: 'pending_review'` and `creationMethod: 'ai_assisted'`.
   - Minor student tutoring requires verified parent/guardian consent when `requireParentConsentForMinorTutoring` is enabled, AND enforces `schoolConfig.activationState === 'active'`.
   - Provisioning Agent outputs are forced to `readOnlyAdvisory: true` and `directInfrastructureMutationAllowed: false` regardless of LLM output.
6. **Zero Frontend Credential Exposure:** Verified automatically by `impersonatedGeminiCredentials.test.ts` Test 10 scanning `src/`, `apps/curriculum-server`, and `apps/curriculum-flow`.
