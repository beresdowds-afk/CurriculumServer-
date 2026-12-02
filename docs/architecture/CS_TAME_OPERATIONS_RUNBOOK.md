# CS-TAME — Operations, Rollout, Recovery & Rollback Runbook

## 1. Failure Modes & Deterministic Responses

| # | Condition | HTTP Status | Error Code | Automated Behaviour | Operator Action |
| :--- | :--- | :---: | :--- | :--- | :--- |
| 1 | Tenant quota exhausted | `429` | `TENANT_QUOTA_EXHAUSTED` | Returns `Retry-After`; isolates tenant; unaffected schools continue normally | Review `/admin/traffic/tenants/:id/summary`; upgrade tier or advise school |
| 2 | Tenant concurrency exhausted | `429` | `TENANT_CONCURRENCY_EXHAUSTED` | Rejects excess concurrent calls; TTL leases auto-expire on replica crash | Inspect slow endpoints or long-running jobs for tenant |
| 3 | Application-instance overload | `429`/`503` | `APPLICATION_INSTANCE_OVERLOAD` | Enforces instance-level cap without harming other instances | Evaluate CS-IIME dedicated placement recommendation |
| 4 | Shared-service overload | `429`/`503` | `SHARED_SERVICE_OVERLOAD` | Enforces service-level budget across tenants | Check shared service downstream latency |
| 5 | Platform resource exhaustion | `503` | `PLATFORM_RESOURCE_EXHAUSTED` | Emergency shedder drops `opportunistic` (75%), `background` (85%), `normal` (92%) while preserving `critical` auth/security | Trigger CS-IIME Path B governed capacity expansion |
| 6 | Distributed limiter unavailable | `503` (critical) / `429` (bounded) | `DISTRIBUTED_LIMITER_UNAVAILABLE` | Circuit breaker opens; critical ops fail closed (`503`); non-critical bounded to 25% emergency cap | Check Memorystore Redis / PostgreSQL connectivity & `/admin/traffic/health` |
| 7 | Database unavailable | `503` | `DATABASE_UNAVAILABLE` | Auth & tenant DB routes fail closed (`503`) | Follow Cloud SQL failover runbook |
| 8 | AI provider unavailable | `502`/`503` | `PROVIDER_UNAVAILABLE` | Central AI Gateway circuit breaker opens; concurrency lease released in `finally` | Verify Vertex AI / Gemini quota & status |

---

## 2. Controlled Rollout Sequence

1. **Apply Migration 060**: Run `npm run db:migrate` against staging PostgreSQL and verify `060_cs_tame_traffic_governance.sql` is recorded in `control_plane.schema_migrations`.
2. **Verify Forced RLS**: Execute `npm run test:postgres` and restricted-role RLS acceptance checks against staging DB.
3. **Configure Coordinator Backend**:
   - Immediate multi-replica mode: set `CSTAME_COORDINATOR_BACKEND=postgresql` (uses `curriculum_platform` DB).
   - High-scale mode (after CS-IIME provisions Memorystore): set `CSTAME_COORDINATOR_BACKEND=redis` and inject `CSTAME_REDIS_URL` via Secret Manager.
4. **Canary Deployment**: Deploy to staging Cloud Run (`maxScale >= 2`), execute distributed multi-replica burst test, verify zero quota multiplication and sub-threshold latency.
5. **Production Cutover**: Enable authoritative enforcement on `curriculum-server` and `curriculum-flow` with live Cloud Monitoring dashboards watching 429/503 rates and coordinator latency.

---

## 3. Emergency Suspension & Restoration

- **Suspend abusive school**:
  `POST /api/v1/server/admin/traffic/tenants/:tenantId/suspend` with `{ "reason": "Confirmed automated scraping / DDoS abuse" }`.
  Takes effect immediately across all replicas for HTTP, AI Gateway, routing, and background jobs.
- **Restore school**:
  `POST /api/v1/server/admin/traffic/tenants/:tenantId/restore`.

---

## 4. Rollback Procedure

1. **Application Rollback**: Route Cloud Run traffic back to the prior immutable `@sha256` revision (`gcloud run services update-traffic --to-revisions=<PREVIOUS>=100`).
2. **Coordinator Fallback**: If Memorystore Redis experiences an outage, switch `CSTAME_COORDINATOR_BACKEND=postgresql` via Cloud Run revision update while maintaining distributed enforcement.
3. **Database Rollback (if ever required before production data reliance)**: Execute the additive drop script documented in `docs/architecture/CS_TAME_DATABASE_DESIGN.md` Section 3.
