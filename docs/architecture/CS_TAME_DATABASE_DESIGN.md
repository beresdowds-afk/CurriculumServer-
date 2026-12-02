# CS-TAME — Database Architecture & Migration Design

- **Forward Migration**: `src/db/migrations/060_cs_tame_traffic_governance.sql`
- **Schema**: `control_plane` (reusing authoritative foreign keys from `production.tenants`, `production.application_instances`, `production.ai_gateway_requests`, `production.permissions`, and `production.role_permissions`).
- **Zero Duplication**: Does not duplicate tenant registries, application-instance tables, custom-domain bindings, or AI usage metering tables.

---

## 1. Tables Introduced

| Table | Purpose | Foreign Keys & Constraints | RLS Boundary |
| :--- | :--- | :--- | :--- |
| `control_plane.cs_tame_traffic_policies` | Versioned traffic policies across `platform`, `tenant`, `application_instance`, `service`, `capability` scopes with effective dates & suspension state | FK `production.tenants(id)`, composite FK `(tenant_id, application_instance_id) -> production.application_instances(tenant_id, id)`, unique `(scope, tuple, version)` | **Forced RLS**: Control-plane ALL; Tenant `SELECT` own rows only (`tenant_id = production.current_tenant_id()`) |
| `control_plane.cs_tame_distributed_counters` | Multi-replica atomic sliding-window counters with idempotency key tracking and TTL expiration | Composite PK `(enforcement_key, window_start_ms)`, index on `expires_at` | **Forced RLS**: Control-plane ONLY |
| `control_plane.cs_tame_concurrency_leases` | Multi-replica TTL-protected concurrency leases (`replica_id`, `expires_at`, `released_at`) preventing leaked slots on crashes | FK `production.tenants(id)`, partial indexes `WHERE released_at IS NULL` | **Forced RLS**: Control-plane ONLY |
| `control_plane.cs_tame_traffic_consumption` | Windowed consumption ledger (requests, rejections, deferrals, errors, P95/P99 latency, upload/download bytes, AI tokens, DB connections peak) | FK `production.tenants(id)`, optional FK `production.ai_gateway_requests(id)` | **Forced RLS**: Control-plane ALL; Tenant `SELECT` own rows only |
| `control_plane.cs_tame_traffic_events` | Immutable governance & security event audit trail (rate limits, noisy neighbours, suspensions, forged headers, cross-tenant blocks, policy changes) | FK `production.tenants(id)`, strict `CHECK` on `event_type` & `severity` | **Forced RLS**: Control-plane ALL; Tenant `SELECT` own rows only |
| `control_plane.cs_tame_capacity_intelligence` | Forecasts, saturation alerts, and advisory `CS_IIME` recommendations (`target_engine = 'CS_IIME'`, `requires_human_approval`) | FK `production.tenants(id)` | **Forced RLS**: Control-plane ONLY |
| `control_plane.cs_tame_background_jobs` | Durable fair-scheduled background job ledger with 6 priority classes, retry backoff, cancellation, and DLQ | FK `production.tenants(id)`, unique `(tenant_id, idempotency_key)` | **Forced RLS**: Control-plane ALL; Tenant `ALL` scoped strictly to own `tenant_id` |

---

## 2. RBAC Permissions Seeded

- `traffic.summary.read` and `traffic.policies.read` are seeded into `production.permissions` and granted only to school administrative roles (`tenant_admin`, `proprietor`, `principal`, `principal_administrator`, `ict_system_administrator`).
- **Platform-wide administration is NEVER granted via tenant roles**: all `/api/v1/server/admin/traffic/*` mutations require a signed `super_admin` token verified against the allowlisted platform administrator set and `production.is_verified_control_plane_context()`.

---

## 3. Rollback & Recovery Procedure

Because Migration 060 is strictly additive and does not alter existing tables, operator rollback is clean and non-destructive:

```sql
BEGIN;
DROP TABLE IF EXISTS control_plane.cs_tame_background_jobs;
DROP TABLE IF EXISTS control_plane.cs_tame_capacity_intelligence;
DROP TABLE IF EXISTS control_plane.cs_tame_traffic_events;
DROP TABLE IF EXISTS control_plane.cs_tame_traffic_consumption;
DROP TABLE IF EXISTS control_plane.cs_tame_concurrency_leases;
DROP TABLE IF EXISTS control_plane.cs_tame_distributed_counters;
DROP TABLE IF EXISTS control_plane.cs_tame_traffic_policies;
DELETE FROM production.role_permissions WHERE permission_code IN ('traffic.summary.read', 'traffic.policies.read');
DELETE FROM production.permissions WHERE code IN ('traffic.summary.read', 'traffic.policies.read');
COMMIT;
```
