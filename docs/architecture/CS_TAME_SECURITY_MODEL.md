# CS-TAME — Security & Tenant Isolation Model

## 1. Authoritative Trust Boundaries

1. **Server-Side Verified Identity Only**:
   - CS-TAME derives tenant identity exclusively from verified `req.trustedTenantContext` (created by `ServerTenantTokenService.verifyTenantToken` + live PostgreSQL session/membership check in `AuthorizationRepository`).
   - Raw `x-tenant-id`, `x-role`, and `x-user-role` headers are **NEVER** trusted as proof of identity.
   - Any authenticated tenant request supplying an `x-tenant-id` header that disagrees with its verified principal is rejected immediately (`403 FORGED_TENANT_HEADER`) and logged as a `critical` event (`forged_header_rejected`).
2. **Elimination of Legacy Shared-Service Header Spoofing**:
   - `server/sharedServices/rateLimiter.ts` previously fell back to `req.headers['x-tenant-id']`. This fallback has been removed; unauthenticated traffic keys strictly on client IP, and authenticated tenant requests enforce header-vs-principal consistency.
3. **Strict Administrative Separation**:
   - `/api/v1/server/admin/traffic/*` enforces `super_admin` (`authorizationMiddleware.platformAdministrator`). School administrators (`tenant_admin`, `proprietor`, `principal`, `ict_system_administrator`) receive `403 FORBIDDEN`.
   - `/api/v1/server/traffic/*` strictly enforces own-tenant scoping. Attempting to query `?tenantId=<other>` or pass `X-Tenant-Id: <other>` returns `403 CROSS_TENANT_FORBIDDEN` and records `cross_tenant_attempt_blocked`.
   - Tenants cannot submit `critical` priority jobs through `/api/v1/server/traffic/jobs` (downgraded to `normal`).
4. **Forced Row-Level Security (PostgreSQL Migration 060)**:
   - Every CS-TAME table enforces `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY`.
   - RLS predicates rely strictly on cryptographically signed transaction contexts (`production.is_verified_control_plane_context()` and `production.current_tenant_id()`), blocking caller-settable session variable spoofing.
   - Policy mutations, distributed counters/leases, and capacity intelligence tables are writable **only** under verified control-plane contexts.
5. **Fail-Closed Behaviour**:
   - Unknown, unverified, TLS-unverified, inactive, or suspended hostnames always fail closed in `CsTameApplicationRouter`.
   - Suspended tenants cannot bypass enforcement via priority escalation, background jobs, or AI Gateway calls.
   - When the distributed coordinator is unreachable, security-critical operations (`critical` priority, auth, payments, or policies with `failClosedOnCoordinatorOutage: true`) fail closed with `503 DISTRIBUTED_LIMITER_UNAVAILABLE`. Non-critical operations degrade to a strict bounded local cap (`25%`) — **never** unlimited traffic.
6. **Zero Secret Leakage & Parameterized SQL**:
   - All PostgreSQL queries use `$1, $2, ...` bind parameters.
   - `CSTAME_REDIS_URL` and secrets live strictly in server-side `process.env` (never prefixed with `VITE_`, never returned in API responses or logs).
