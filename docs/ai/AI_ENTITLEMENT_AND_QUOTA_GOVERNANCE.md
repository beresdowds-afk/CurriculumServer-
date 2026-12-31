# AI Entitlement, Commercial Budget & Quota Governance

**Implementation:** `server/ai/authAndEntitlement.ts`, `server/ai/usageMetering.ts`, `server/ai/gatewayService.ts`, `server/ai/rateLimiter.ts`
**Database Objects:** `production.tenant_ai_entitlements`, `production.school_ai_configurations`, `production.ai_quota_reservations`, `production.reserve_ai_quota(...)` (Migrations `098` & `112`)

---

## 1. Effective Budget Hierarchy (Strictest Cap Wins)

`computeEffectiveAiBudget()` computes a single authoritative execution envelope for every school AI request by selecting the **most restrictive** limit across all four governance layers — wired live on every `CentralAiGatewayService.execute()` invocation:

1. **Platform Global Limits (Live):** `control_plane.ai_platform_provider_configs` (`global_daily_request_limit`, `global_monthly_token_limit`, `global_rate_limit_rpm`) loaded by `PostgresAiGatewayStore.getPlatformProviderConfig()` and passed into `authorizeAndEnforceEntitlement()` as `platformGlobalLimits`.
2. **Commercial Subscription Allocation:** `commercial_monthly_token_cap` on `tenant_ai_entitlements` and `authorized_commercial_token_cap` on `school_ai_configurations`.
3. **Tenant AI Entitlement:** `daily_request_limit`, `monthly_request_limit`, `monthly_token_limit`, `max_concurrent_requests`, `allowed_capabilities`, `allowed_models`.
4. **School Local Configuration:** `monthly_token_budget` and `soft_cap_percent` in `school_ai_configurations`.

The binding source (`platform_global_limit`, `commercial_subscription_allocation`, `tenant_ai_entitlement`, or `school_ai_configuration`) is recorded in request metadata and quota denial responses for full commercial transparency.

---

## 2. Multi-Instance Concurrency-Safe Quota Reservation

To eliminate check-then-act race conditions across horizontally scaled Cloud Run instances, Migration `098` introduces `production.ai_quota_reservations` and the atomic PostgreSQL function `production.reserve_ai_quota(...)` (11 parameters):

1. **Advisory Transaction Lock:** Acquires `pg_advisory_xact_lock(hashtextextended(tenant_id || ':' || application_instance_id, 0))` for the duration of the reservation transaction, serializing concurrent quota reservations for the same school instance without blocking unrelated schools.
2. **Stale Reservation Expiry:** Expires any previously `reserved` rows whose `expires_at <= now()` (`status = 'expired'`) so crashed containers never permanently leak quota.
3. **Idempotent Retry Deduplication:** If a non-expired `reserved` or `settled` row already exists for `(tenant_id, application_instance_id, reservation_key)`, returns the existing reservation without double-charging.
4. **Atomic Enforcement:** Sums settled tokens + active in-flight reserved tokens for the current **UTC billing period (`YYYY-MM`)** and daily/monthly request counts for the **UTC day (`YYYY-MM-DD`)**.
   - If daily requests, monthly requests, or projected monthly tokens exceed the effective cap, returns `allowed = false` with an explicit `denial_reason` (`DAILY_REQUEST_QUOTA_EXCEEDED`, `MONTHLY_REQUEST_QUOTA_EXCEEDED`, `MONTHLY_TOKEN_BUDGET_EXCEEDED`) -> Gateway returns `429 QUOTA_EXCEEDED`.
5. **Settlement on Success:** Once Vertex AI responds with authentic `usageMetadata`, `settleQuotaReservation()` updates the reservation to `status = 'settled'` with the exact `actualTotalTokens` and links `request_id`.
6. **Zero-Leakage Rollback on Failure:** If prompt validation, model routing, traffic limiting, Vertex AI execution, or response validation fails, `releaseQuotaReservation()` marks the reservation `status = 'released'` with `release_reason`, immediately returning reserved tokens and request count to the school's balance.

---

## 3. Billing Period Semantics

- **Canonical Timezone:** All quota windows use **UTC** (`YYYY-MM` for monthly billing periods and `YYYY-MM-DD` for daily request caps).
- **Period Reset:** Advancing across `YYYY-MM` or `YYYY-MM-DD` UTC boundaries opens a fresh quota window automatically with zero background cron dependency.
- **Soft Cap vs. Hard Cap:** Crossing `softCapPercent` (default `85%`) flags `softCapWarning: true` in audit/request telemetry while allowing continued operation up to `100%` of `effectiveMonthlyTokenCap`, where hard enforcement returns `429 QUOTA_EXCEEDED`.

---

## 4. Application & Capability Registry Coverage (Migration `112`)

Migration `112` aligns PostgreSQL `CHECK` constraints across `production.tenant_ai_entitlements`, `production.ai_gateway_requests`, `production.ai_gateway_usage_metrics`, and `production.ai_gateway_audit_events` to permit all five registered platform applications (`CURRICULUM_SERVER`, `CURRICULUM_FLOW`, `SCHOOL_INSTANCE`, `PROVISIONING_AGENT`, `TEACHERS_SUITE`) and seeds missing capability rows (`ASSIGNMENT_GENERATION`, `LECTURE_NOTES_GENERATION`, `TEACHING_GUIDE_GENERATION`) in `production.ai_gateway_capabilities`.

---

## 5. Per-Tenant Rate Limiting & Noisy-Neighbor Protection

- `AiGatewayTrafficController` (backed by CS-TAME governance when mounted) enforces per-tenant/per-capability RPM and concurrency leases independently per `(tenantId, applicationInstanceId, capability)`.
- Tenant A saturating its quota (`429 QUOTA_EXCEEDED`), RPM (`429 RATE_LIMIT_EXCEEDED` with `Retry-After`), or concurrency limit (`429 CONCURRENCY_LIMIT_EXCEEDED`) never affects Tenant B's execution latency or quota availability.
