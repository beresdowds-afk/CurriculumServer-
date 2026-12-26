# AI Platform Administration Guide

**Owner:** Platform Control Plane (`super_admin`)
**Implementation:** `server/ai/advisorAndAdminService.ts`, `server/ai/advisorAndAdminRoutes.ts`, `server/ai/gatewayService.ts`, `server/ai/router.ts`
**Persistence:** `control_plane.ai_platform_provider_configs`, `control_plane.ai_platform_admin_audit_logs` (Migration `098`)

---

## 1. Platform Control-Plane Capabilities

Platform administrators govern the entire central Gemini / Vertex AI infrastructure through authenticated control-plane endpoints requiring `super_admin` verification (and MFA/control-plane assurance in production):

| Capability | Route / Service Method | Runtime Effect |
| :--- | :--- | :--- |
| View & update provider config | `GET / PUT /api/platform/ai/provider-config` | Updates default `fast`/`standard`/`reasoning` models, fallback model, global daily/monthly limits, pricing rates; invalidates Gateway live config cache immediately. |
| Emergency AI shutdown | `POST /api/platform/ai/emergency-shutdown` | Sets `emergency_shutdown = true` in `control_plane.ai_platform_provider_configs` and invalidates Gateway cache. Every incoming Gateway request immediately fails closed with `503 PROVIDER_UNAVAILABLE`. |
| Model Registry inspection | `GET /api/platform/ai/models` | Lists registered Gemini models, tiers, region availability, sampling-parameter policy, and active/disabled status. |
| Model enable/disable toggle | `POST /api/platform/ai/models/:modelId/toggle` | Adds/removes a registered model in `disabled_models`. If disabled, router falls back to an approved enabled fallback model or fails closed (`503`). |
| Capability enable/disable toggle | `POST /api/platform/ai/capabilities/:capabilityId/toggle` | Adds/removes a capability in `disabled_capabilities` and updates `production.ai_gateway_capabilities`. |
| Authenticated health probe | `GET / POST /api/platform/ai/health-probe` | Executes `CentralAiGatewayService.probeProviderHealth()` distinguishing `healthy`, `unconfigured`, `auth_impersonation_failed`, `model_unavailable`, `circuit_breaker_open`, and `provider_unavailable`. |
| Platform-wide usage analytics | `GET /api/platform/ai/usage-analytics` | Joins `production.ai_gateway_requests` and `production.ai_gateway_usage_metrics` across UTC periods, by application, capability, model, and school instance. |
| Immutable admin audit log | `GET /api/platform/ai/audit-logs` | Reads append-only `control_plane.ai_platform_admin_audit_logs` protected by Forced RLS and database immutability trigger. |

---

## 2. Live Governance Cache Invalidation

- `CentralAiGatewayService` caches `control_plane.ai_platform_provider_configs` with a short TTL (`5,000 ms` default) to avoid per-request control-plane read amplification while ensuring fast propagation across multi-instance Cloud Run containers.
- Every mutating admin action calls `gateway.invalidatePlatformConfigCache()` on the executing instance immediately so emergency shutdowns and model/capability toggles take effect with zero delay on that instance and within <= 5 seconds across all horizontal Cloud Run replicas.

---

## 3. Model Validation & Safe Change Controls

- `updatePlatformProviderConfig()` validates every submitted `defaultFastModel`, `defaultStandardModel`, `defaultReasoningModel`, and `fallbackModel` against `validateRegisteredGeminiModel()`.
- Deprecated models (`gemini-1.5-*`, `gemini-2.0-*`, `gemini-2.5-*`) and unregistered model IDs are rejected with `400 VALIDATION_ERROR` before persistence.
- Platform responses NEVER expose raw credentials, API keys, service-account JSON payloads, or bearer tokens.

---

## 4. Immutable Administrative Audit Trail

Every platform admin mutation writes an immutable record into `control_plane.ai_platform_admin_audit_logs` containing:
- `actor_id`, `actor_email`, `actor_role`
- `action` (e.g., `update_provider_config`, `emergency_shutdown_enabled`, `model_disabled`, `capability_toggled`, `school_ai_activated`, `school_ai_suspended`, `school_ai_restored`, `school_ai_revoked`)
- `target_type`, `target_id`, `tenant_id`, `application_instance_id`
- `reason`, `before_state`, `after_state`, `correlation_id`, `created_at`

Migration `098` installs `control_plane.reject_ai_admin_audit_mutation()` (`BEFORE UPDATE OR DELETE`) so historical governance actions cannot be tampered with or deleted by application roles.
