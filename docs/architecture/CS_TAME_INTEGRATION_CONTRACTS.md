# CS-TAME — Integration Contracts & REST API Specification

## 1. Internal Platform Integration Contracts

### 1.1 Central AI Gateway (`server/ai/rateLimiter.ts`, `server/ai/gatewayService.ts`)
- `CentralAiGatewayService` accepts `csTameManager` via `CentralAiGatewayDependencies` and delegates every AI execution to `AiGatewayTrafficController.enforceWithCsTame(...)`.
- Enforcement key: `curriculum-server:<verifiedTenantId>:<applicationInstanceId>:ai-gateway:<capabilityId>`.
- Preserves existing `AiGatewayRequestEnvelope`, `AiGatewayResponseEnvelope`, Gemini provider routing, idempotency, entitlement verification, and `production.ai_gateway_*` metering tables.
- When CS-TAME rejects a request:
  - `TENANT_CONCURRENCY_EXHAUSTED` → `AiGatewayError('CONCURRENCY_LIMIT_EXCEEDED', 429)`
  - `TENANT_SUSPENDED` → `AiGatewayError('FORBIDDEN', 403)`
  - `TENANT_QUOTA_EXHAUSTED` → `AiGatewayError('RATE_LIMIT_EXCEEDED', 429)` with `Retry-After` header.

### 1.2 Shared Services Rate Limiter (`server/sharedServices/rateLimiter.ts`)
- `createSlidingWindowRateLimiter` no longer trusts raw `x-tenant-id` headers.
- When a verified server-side principal (`req.trustedTenantContext`) is present and disagrees with `x-tenant-id`, responds `403 FORGED_TENANT_HEADER`.
- When wired with `csTameManager`, delegates all rate-limit & concurrency enforcement to CS-TAME's distributed coordinator and emits `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`, and `X-CS-TAME-Backend` headers.

### 1.3 CS-IIME Handoff Contract (`CsTameCapacityRecommendation`)
- CS-TAME emits typed advisory records (`targetEngine: 'CS_IIME'`, `requiresHumanApproval: true`) persisted to `control_plane.cs_tame_capacity_intelligence`.
- CS-TAME never calls `gcloud`, Cloud Run APIs, or PostgreSQL schema/DDL commands directly.

---

## 2. REST API Contracts

### 2.1 Tenant-Facing Traffic API (`/api/v1/server/traffic/*`)
Requires verified school tenant authentication + `traffic.summary.read` or `traffic.policies.read`. Strictly scoped to caller's verified `tenantId` (cross-tenant query or header mismatch returns `403 CROSS_TENANT_FORBIDDEN` and records a critical security event).

| Method | Path | Auth / Permission | Purpose |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/v1/server/traffic/health` | Public / Health Probe | Distributed coordinator reachability & circuit state |
| `GET` | `/api/v1/server/traffic/summary` | `traffic.summary.read` | Own school allocation, live consumption, concurrency, warnings |
| `GET` | `/api/v1/server/traffic/instances/:instanceId` | `traffic.summary.read` | Own application-instance traffic summary |
| `GET` | `/api/v1/server/traffic/policy` | `traffic.policies.read` | Effective resolved traffic policy (logical vs physical cap) |
| `GET` | `/api/v1/server/traffic/usage` | `traffic.summary.read` | Historical windowed traffic consumption records |
| `GET` | `/api/v1/server/traffic/events` | `traffic.summary.read` | Own rate-limit, concurrency, and noisy-neighbour events |
| `GET` | `/api/v1/server/traffic/jobs` | `traffic.summary.read` | Own fair-scheduled background workload queue |
| `POST` | `/api/v1/server/traffic/jobs` | `traffic.summary.read` | Enqueue tenant background job (`critical` disallowed for tenants) |
| `POST` | `/api/v1/server/traffic/jobs/:jobId/cancel` | `traffic.summary.read` | Cancel own queued/retrying background job |

### 2.2 Platform Administrator Traffic API (`/api/v1/server/admin/traffic/*`)
Strictly restricted to authenticated `super_admin` (`authorizationMiddleware.platformAdministrator`). Every school administrator receives `403 FORBIDDEN`.

| Method | Path | Purpose |
| :--- | :--- | :--- |
| `GET` | `/api/v1/server/admin/traffic/health` | Coordinator health, replica ID, physical capacity baseline |
| `GET` | `/api/v1/server/admin/traffic/overview` | Platform-wide active tenants, instances, concurrency, DB/Cloud Run saturation, queue depth |
| `GET` | `/api/v1/server/admin/traffic/metrics` | P50/P95/P99 latency, endpoint breakdown, queue stats, totals |
| `GET` | `/api/v1/server/admin/traffic/tenants/:tenantId/summary` | Any school tenant traffic summary & allocation |
| `GET` | `/api/v1/server/admin/traffic/instances/:instanceId/summary` | Any application-instance summary (shared or dedicated) |
| `GET` | `/api/v1/server/admin/traffic/policies` | List versioned traffic policies across all scopes |
| `POST` | `/api/v1/server/admin/traffic/policies` | Create or version policy (audited) |
| `POST` | `/api/v1/server/admin/traffic/tenants/:tenantId/suspend` | Suspend abusive tenant traffic immediately (audited) |
| `POST` | `/api/v1/server/admin/traffic/tenants/:tenantId/restore` | Restore suspended tenant traffic (audited) |
| `POST` | `/api/v1/server/admin/traffic/routing/resolve` | Inspect authoritative hostname routing & policy decision |
| `GET` | `/api/v1/server/admin/traffic/usage` | Platform-wide or filtered consumption ledger |
| `GET` | `/api/v1/server/admin/traffic/events` | Platform-wide traffic & security events |
| `GET` | `/api/v1/server/admin/traffic/recommendations` | Advisory CS-IIME infrastructure recommendations |
| `POST` | `/api/v1/server/admin/traffic/forecast` | Generate peak-hour / exam-period surge forecast & recommendations |
| `GET` | `/api/v1/server/admin/traffic/jobs` | Platform-wide background queue inspection |
