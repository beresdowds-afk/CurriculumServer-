# AI Security, Prompt Hardening & Multi-Tenant Isolation

**Implementation:** `server/ai/authAndEntitlement.ts`, `server/ai/routes.ts`, `server/ai/promptOrchestrator.ts`, `server/ai/usageMetering.ts`, `src/db/migrations/098_central_ai_vertex_production_readiness.sql`

---

## 1. Authentication & Session Verification (Fail-Closed)

1. Every HTTP request to `/api/ai/v1/*` requires a cryptographically signed `Authorization: Bearer <token>` verified via `ServerTenantTokenService`.
2. Platform control-plane tokens are recognized strictly via `isPlatformAdminTokenContext()` (`role === 'super_admin'`, `tenantId === 'platform-control-plane'`, `issuer === 'CurriculumServer-ControlPlane'`, `audience === 'platform-control-plane'`).
3. Tenant/school callers MUST pass live session and membership verification against PostgreSQL via `AuthorizationRepository.authorize(verifiedTenant, userId, sessionId)`.
   - If PostgreSQL authorization is unavailable -> `503 AUTHORIZATION_UNAVAILABLE` (fail closed).
   - If session is revoked or membership is suspended/inactive -> `403 FORBIDDEN` (provider is never called).

---

## 2. Application-Level & Database-Level Tenant Isolation

### Application Layer
- Non-platform callers can NEVER supply a `tenantId` (in body, query string, or `x-tenant-id` header) that differs from their cryptographically verified token `tenantId`; mismatches fail with `403 TENANT_ISOLATION_VIOLATION`.
- Non-UUID tenant identifiers fail closed with `403 TENANT_ISOLATION_VIOLATION`.
- Cross-instance substitution (`applicationInstanceId` belonging to another tenant or mismatched application type, e.g., invoking CBT capability with a non-CBT instance) fails closed with `403 ENTITLEMENT_DENIED`.
- `GET /api/ai/v1/usage?tenantId=<otherTenant>` fails closed with `403 TENANT_ISOLATION_VIOLATION`.
- School admins cannot raise `monthlyTokenBudget` above `authorized_commercial_token_cap` (`403 FORBIDDEN`).

### PostgreSQL Layer (Migration `098`)
All 7 AI tenant-scoped tables enforce **Row Level Security + `FORCE ROW LEVEL SECURITY`** requiring `production.verified_authorization_context_kind() = 'tenant'` and `tenant_id = production.current_tenant_uuid()` (or verified `control_plane` context for platform admin operations):
1. `production.tenant_ai_entitlements`
2. `production.school_ai_configurations`
3. `production.school_ai_activation_events`
4. `production.ai_quota_reservations`
5. `production.ai_gateway_requests`
6. `production.ai_gateway_usage_metrics`
7. `production.ai_gateway_audit_events`

Additional database triggers installed by Migration `098`:
- `production.reject_ai_tenant_reassignment()` prevents `UPDATE` statements from changing `tenant_id` on any of the 7 AI tenant tables.
- `production.reject_ai_audit_event_mutation()` makes `production.ai_gateway_audit_events` strictly append-only.
- `control_plane.reject_ai_admin_audit_mutation()` makes `control_plane.ai_platform_admin_audit_logs` strictly append-only.

---

## 3. Prompt Injection, SSRF & Secret Leakage Defenses

1. **Protected Field Rejection (`promptOrchestrator.ts`):** Payloads containing `systemInstruction`, `system_instruction`, `rawSystemPrompt`, or `promptTemplateOverride` are rejected with `400 VALIDATION_ERROR`.
2. **Directive & Fence-Breakout Filtering:** Payloads matching instruction-override attempts, `</RETRIEVED_NERDC_CURRICULUM_DATA>` fence breakouts, GCP metadata SSRF URLs (`169.254.169.254` and `metadata.google.internal/computeMetadata`), or private key blocks (`BEGIN PRIVATE KEY`) are rejected before provider invocation.
3. **Input Hygiene:** Strips null bytes and zero-width characters (`\u200B-\u200D\uFEFF`) and enforces strict payload (`48 KB`) and response (`AI_GATEWAY_MAX_RESPONSE_CHARS`) ceilings.
4. **Metadata Redaction (`sanitizeMetadataForPersistence`):** Recursively redacts keys matching `token`, `secret`, `password`, `authorization`, `apiKey`, `credential`, or `privateKey` (and Bearer/Google `AIza`/`ya29.` token prefixes) before writing to `request_metadata` or audit `details`.
5. **Teacher Review & Minor Safeguarding:**
   - All generated exams, CBT papers, and school question-bank items are stamped `reviewStatus: 'pending_review'` and `creationMethod: 'ai_assisted'`.
   - Minor student tutoring requires verified parent/guardian consent when `requireParentConsentForMinorTutoring` is enabled.
   - Provisioning Agent outputs are forced to `readOnlyAdvisory: true` and `directInfrastructureMutationAllowed: false` regardless of LLM output.
