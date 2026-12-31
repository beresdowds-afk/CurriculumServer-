# AI Platform Administration Guide

**Owner:** Platform Control Plane (`super_admin`)
**Implementation:** `server/ai/advisorAndAdminService.ts`, `server/ai/advisorAndAdminRoutes.ts`, `server/ai/schoolAiActivationService.ts`, `server/ai/gatewayService.ts`, `server/ai/router.ts`
**Persistence:** `control_plane.ai_platform_provider_configs`, `control_plane.ai_platform_admin_audit_logs` (Migrations `098` & `112`)

---

## 1. Platform Control-Plane Endpoints (`/api/v1/platform/ai/*`)

Platform administrators govern the entire central Gemini / Vertex AI infrastructure through authenticated control-plane endpoints mounted under `/api/v1` in `server.ts`, requiring verified `super_admin` authority (and MFA/control-plane assurance in production):

| Capability | Mounted HTTP Route | Runtime Effect |
| :--- | :--- | :--- |
| View & update provider config | `GET / PUT /api/v1/platform/ai/provider` | Updates default `fast`/`standard`/`reasoning` models, fallback model, `globalDailyRequestLimit`, `globalMonthlyTokenLimit`, `globalRateLimitRpm`, and pricing overrides; invalidates Gateway live config cache immediately. |
| Emergency AI shutdown | `POST /api/v1/platform/ai/emergency-shutdown` | Sets `emergency_shutdown = true/false` in `control_plane.ai_platform_provider_configs` and invalidates Gateway cache. When enabled, every incoming Gateway request immediately fails closed with `503 PROVIDER_UNAVAILABLE`. |
| Model Registry inspection | `GET /api/v1/platform/ai/models` | Lists registered Gemini models (`gemini-4-hydrogen`, `gemini-4-neon`, `gemini-3.5-flash-lite`, `gemini-3.1-flash-lite`, `gemini-4-argon`, `gemini-4-carbon`), tiers, region availability, sampling-parameter policy, and active/disabled status. |
| Model enable/disable toggle | `PUT /api/v1/platform/ai/models/:modelId/status` | Adds/removes a registered model in `disabled_models`. If disabled, router falls back to an approved enabled fallback model or fails closed (`503`). |
| Capability enable/disable toggle | `PUT /api/v1/platform/ai/capabilities/:capabilityId/status` | Adds/removes a capability in `disabled_capabilities` and updates `production.ai_gateway_capabilities`. |
| Authenticated health probe | `POST /api/v1/platform/ai/provider/probe` | Executes `CentralAiGatewayService.probeProviderHealth()` distinguishing `healthy`, `unconfigured`, `auth_impersonation_failed`, `model_unavailable`, `circuit_breaker_open`, and `provider_unavailable`. |
| Platform-wide usage analytics | `GET /api/v1/platform/ai/usage` & `GET /api/v1/platform/ai/usage/by-school` | Joins `production.ai_gateway_requests` and `production.ai_gateway_usage_metrics` across UTC periods, by application, capability, model, and school instance. |
| School AI lifecycle & governance | `POST /api/v1/platform/ai/schools/:tenantId/instances/:instanceId/{activate,suspend,restore,revoke}` | Executes fail-closed, auditable school AI activation, suspension, restoration (with mandatory approval reference), and revocation. |
| School AI status inspection | `GET /api/v1/platform/ai/schools/:tenantId/instances/:instanceId/status` | Returns the school instance's active entitlement, school configuration, commercial cap, and recent activation lifecycle events. |
| School commercial cap adjustment | `PUT /api/v1/platform/ai/schools/:tenantId/instances/:instanceId/commercial-cap` | Updates `commercial_monthly_token_cap` and `authorized_commercial_token_cap`, automatically clamping `monthly_token_budget` if higher, and logs `school_commercial_cap_updated`. |
| Commercial subscription sync | `POST /api/v1/platform/ai/schools/:tenantId/instances/:instanceId/reconcile-subscription` | Immediately suspends AI on `suspended`/`expired` subscriptions, revokes AI on `cancelled`/`revoked` subscriptions, and syncs `active`/`grace_period` status without bypassing explicit restoration approval for suspended schools. |
| Immutable admin audit log | `GET /api/v1/platform/ai/audit-logs` | Reads append-only `control_plane.ai_platform_admin_audit_logs` protected by Forced RLS and database immutability trigger. |

---

## 2. Live Governance Cache Invalidation & Production Fail-Closed Behavior

- `CentralAiGatewayService` caches `control_plane.ai_platform_provider_configs` with a short TTL (`5,000 ms` default) to avoid per-request control-plane read amplification while ensuring fast propagation across multi-instance Cloud Run containers.
- Every mutating admin action calls `gateway.invalidatePlatformConfigCache()` on the executing instance immediately so emergency shutdowns and model/capability toggles take effect with zero delay on that instance and within `<= 5 seconds` across all horizontal Cloud Run replicas.
- **Fail-Closed on Control-Plane DB Errors (Production):** In production runtime (`NODE_ENV=production` or `K_SERVICE`), if `PostgresAiGatewayStore.getPlatformProviderConfig()` or `isCapabilityEnabled()` encounters a PostgreSQL outage or query error, it throws `503 PROVIDER_UNAVAILABLE` instead of falling back to permissive defaults. An emergency shutdown or disabled capability can NEVER be bypassed during a database outage.

---

## 3. Model Validation & Safe Change Controls

- `updatePlatformProviderConfig()` validates every submitted `defaultFastModel`, `defaultStandardModel`, `defaultReasoningModel`, and `fallbackModel` against `validateRegisteredGeminiModel()`.
- Deprecated models (`gemini-1.5-*`, `gemini-2.0-*`, `gemini-2.5-*`) and unregistered model IDs are rejected with `400 VALIDATION_ERROR` before persistence.
- Platform responses NEVER expose raw credentials, API keys, service-account JSON payloads, or bearer tokens.

---

## 4. Immutable Administrative Audit Trail

Every platform admin mutation writes an immutable record into `control_plane.ai_platform_admin_audit_logs` containing:
- `actor_id`, `actor_email`, `actor_role`
- `action` (e.g., `provider_config_updated`, `emergency_shutdown_enabled`, `emergency_shutdown_disabled`, `model_disabled`, `model_enabled`, `capability_disabled`, `capability_enabled`, `provider_health_probed`, `school_ai_activated`, `school_ai_suspended`, `school_ai_restored`, `school_ai_revoked`, `school_commercial_cap_updated`)
- `target_type`, `target_id`, `tenant_id`, `application_instance_id`
- `reason`, `before_state`, `after_state`, `correlation_id`, `created_at`

Migration `098` installs `control_plane.reject_ai_admin_audit_mutation()` (`BEFORE UPDATE OR DELETE`) and Migration `112` revokes all `PUBLIC` privileges so historical governance actions cannot be tampered with or deleted by application roles.
