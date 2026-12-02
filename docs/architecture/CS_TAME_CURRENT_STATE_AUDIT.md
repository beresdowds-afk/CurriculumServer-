# CS-TAME — Current-State Repository & Infrastructure Audit

- **Repository**: `beresdowds-afk/CurriculumServer-`
- **Target GCP Project**: `curious-subject-477114-e4` (`europe-west1`)
- **Audit Mode**: Strict Read-Only Discovery (zero source mutations, zero live GCP mutations prior to audit completion)
- **Classification Legend**:
  - `IMPLEMENTED AND VERIFIED`
  - `IMPLEMENTED BUT NOT INTEGRATED`
  - `PARTIALLY IMPLEMENTED`
  - `DOCUMENTED ONLY`
  - `NOT IMPLEMENTED`
  - `DEPLOYMENT NOT VERIFIED`

---

## 1. Existing Traffic-Control Implementation Inventory

| Component | Path | Purpose | Classification | Imported & Executed | Tenant-Aware | Instance-Aware | Storage | Multi-Replica Safe | Cross-Service | Shared & Dedicated | Key Risks / Limitations |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Shared Sliding-Window Rate Limiter** | `server/sharedServices/rateLimiter.ts` | Express middleware rate limiter used by `server.ts`, `billingPaymentsServer.ts`, `messaging/routes.ts`, `hr/routes.ts`, `questionBank`, `assessments`, `analytics`, `lessonPlanning` | `PARTIALLY IMPLEMENTED` | Yes (mounted across 10+ route groups) | Weakly (falls back to untrusted `x-tenant-id` header at line 36!) | No | In-memory `Map` | **No** (resets on restart; scales quota by N replicas) | No | No | **CRITICAL**: trusts raw `x-tenant-id` header when `trustedTenantContext` is absent; per-replica memory resets on restart; no concurrency limits. |
| **AI Gateway Traffic Controller** | `server/ai/rateLimiter.ts` | Sliding-window RPM + concurrency limiter inside `CentralAiGatewayService` (`server/ai/gatewayService.ts`) | `PARTIALLY IMPLEMENTED` | Yes (`gatewayService.ts:652-653`) | Yes (`${tenantId}:${capability}`) | No (omits `applicationInstanceId` & `serviceId`) | In-memory `Map` | **No** (each Cloud Run instance has separate bucket/slots) | No | No | In-memory only; concurrency slot leak if unhandled process crash; no distributed lease TTL; AI Gateway acts as isolated limiter. |
| **CMAG OTP Sliding Bucket Limiter** | `server/messaging/otpService.ts` | Per-IP, per-recipient, per-tenant, per-app OTP throttling (`SlidingBucketLimiter`) | `PARTIALLY IMPLEMENTED` | Yes (`CmagOtpService`) | Yes | No | In-memory `Map` | **No** | No | No | Isolated in-memory limiter; not centrally governed or observable. |
| **Billing & Payments Server Limiters** | `server/billingPaymentsServer.ts` | Express rate limiters on `/api/v1/server/payments` and `/api/v1/cloud-billing` | `PARTIALLY IMPLEMENTED` | Yes (`billingPaymentsServer.ts:363-376`) | No (`req.ip` only) | No | In-memory `Map` | **No** | No | No | IP-only key; no tenant quota enforcement; separate standalone process from Unified Backend. |
| **Client-Side Job Queue Manager** | `src/services/jobQueueService.ts` | Client-side background job list with mock `INITIAL_BACKGROUND_JOBS` and static `tenantPolicies` | `IMPLEMENTED BUT NOT INTEGRATED` | Only imported by `src/services/tenantIsolationTests.ts` | Mocked | No | Client memory | **No** | No | No | Contains hardcoded seed jobs (`tenant-kings-college`, etc.); not a server-side durable or fair-scheduled worker queue. |
| **Central AI Gateway Auth, Entitlement & Metering** | `server/ai/authAndEntitlement.ts`, `server/ai/usageMetering.ts`, `src/db/migrations/017_central_ai_gateway.sql` | Cryptographically verified tenant auth, DB-backed daily/monthly request quotas, token metering, idempotency, Forced RLS | `IMPLEMENTED AND VERIFIED` | Yes (`/api/ai/v1/*`) | Yes (verified DB principal + RLS) | Yes (`application_instance_id`) | PostgreSQL (`production.ai_gateway_*`) | Yes (for daily/monthly counts) | AI only | Yes | Reusable foundation; daily/monthly DB counts complement real-time distributed RPS/concurrency enforcement, which is missing. |
| **Verified Tenant Token & DB Context** | `server/tenantTokenService.ts`, `server/db/tenantContext.ts`, `server/authorization/middleware.ts`, `server/authorization/applicationInstanceScope.ts` | HMAC-signed tenant/platform tokens, live PostgreSQL membership/session check, signed DB transaction contexts, instance scope conflict rejection | `IMPLEMENTED AND VERIFIED` | Yes (authoritative across Unified Backend) | Yes (strict server-side) | Yes (`resolveApplicationInstanceScope`) | PostgreSQL + HMAC | Yes | Yes | Yes | Strong reusable identity boundary. CS-TAME must consume this directly and never invent a parallel auth mechanism. |
| **Custom Domain Service & CS-IIME Routing Registry** | `server/domains/customDomainService.ts`, `server/csiime/capacityAndPlacementEngine.ts`, `src/services/domainRouter.ts` | Custom domain ownership verification (`production.custom_domain_bindings`), CS-IIME verified DNS/TLS workload routes (`control_plane.cs_iime_tenant_workload_routes`), frontend build-locked identity | `IMPLEMENTED AND VERIFIED` | Yes (`/api/v1/domains/*`, `/api/v1/csiime/routing/*`) | Yes | Yes | PostgreSQL (Forced RLS) | Yes | Yes | Yes | Reusable authoritative registries. Missing unified runtime CS-TAME traffic-routing policy evaluator connecting resolved routes to live traffic quotas. |
| **CS-IIME Capacity & Cost Intelligence** | `server/csiime/capacityAndPlacementEngine.ts`, `src/db/migrations/059_cs_iime_governed_execution_capacity_and_cost.sql` | Provider-observed Cloud Run capacity snapshots, placement ledger, shared-flow expansion cooldown guardrail, BigQuery billing export | `IMPLEMENTED AND VERIFIED` | Yes (`/api/v1/csiime/*`) | Yes | Yes | PostgreSQL (Forced RLS) | Yes | Control plane | Yes | Authoritative infrastructure execution plane. CS-TAME must emit advisory recommendations to CS-IIME without directly mutating GCP. |
| **Instance Lifecycle Manager** | `server/instanceLifecycleManager.ts` | Local JSON file-backed governed instance metadata with seed records | `PARTIALLY IMPLEMENTED` | Yes (legacy dev/control endpoints) | Yes | Yes | Local JSON (`data/*.json`) | **No** | No | Mixed | Legacy JSON store; must not be treated as authoritative over PostgreSQL `production.application_instances` / `control_plane.cs_iime_workload_placements`. |
| **PostgreSQL Connection Pool** | `server/db/postgres.ts` | Single `pg.Pool` (`max: 10`, `connectionTimeoutMillis: 5000`, `statement_timeout: 15000`) | `IMPLEMENTED AND VERIFIED` | Yes | Per-tx signed RLS | Per-tx | PostgreSQL | Pool is per-replica (`max=10`) | Unified Backend | Shared | No per-tenant DB connection budget or pool saturation telemetry; 50 replicas × 10 conns = 500 max connections if unmanaged. |

---

## 2. Live GCP & Runtime Infrastructure Audit (`curious-subject-477114-e4`, `europe-west1`)

### Environment Observation
- The audit execution environment does **not** have `gcloud`, `psql`, `redis-cli`, GCP IAM credentials, or `.git` metadata attached.
- Accordingly, live GCP runtime inspection is classified as `DEPLOYMENT NOT VERIFIED`. Repository deployment manifests were audited directly instead.

### Repository Infrastructure Manifests Audited

| Infrastructure Asset | Repository Evidence | Classification | Key Findings |
| :--- | :--- | :--- | :--- |
| **Curriculum Flow Cloud Run Manifest** | `deploy/cloud-run/curriculum-flow-service.yaml` | `IMPLEMENTED AND VERIFIED` (manifest) / `DEPLOYMENT NOT VERIFIED` (live) | `minScale: 1`, `maxScale: 50`, `containerConcurrency: 100`, `timeoutSeconds: 300`, `cpu: 1000m`, `memory: 1024Mi`, ingress `all`, SA `curriculum-flow-runtime@curious-subject-477114-e4.iam.gserviceaccount.com`. Theoretical ceiling: 5,000 concurrent requests across 50 replicas — **zero tenant-level fairness**. |
| **Curriculum Server Cloud Run Manifest** | `deploy/cloud-run/curriculum-server-service.yaml` | `IMPLEMENTED AND VERIFIED` (manifest) / `DEPLOYMENT NOT VERIFIED` (live) | `minScale: 1`, `maxScale: 20`, `containerConcurrency: 80`, `timeoutSeconds: 300`, `cpu: 1000m`, `memory: 1024Mi`, SA `curriculum-server-runtime@curious-subject-477114-e4.iam.gserviceaccount.com`. |
| **Independent CI/CD & Cloud Build** | `.github/workflows/deploy-curriculum-server.yml`, `deploy-curriculum-flow.yml`, `cloudbuild.yaml` | `IMPLEMENTED AND VERIFIED` (repo) / `DEPLOYMENT NOT VERIFIED` (live) | Immutable `@sha256` digest deploys via WIF (`curriculum-ci-deployer`). Explicit target guard in `cloudbuild.yaml`. |
| **Global External Application Load Balancer / Serverless NEGs / URL Maps** | `docs/architecture/GLOBAL_LOAD_BALANCER_AND_ROUTING.md` | `DOCUMENTED ONLY` | Architecture is documented, but no IaC/Terraform or verified live NEG/URL-map export exists in repo. |
| **Cloud Armor Policies** | None in repository | `NOT IMPLEMENTED` | No Cloud Armor WAF or edge IP rate-limiting policy definitions exist in repo; live state `DEPLOYMENT NOT VERIFIED`. |
| **Memorystore for Redis (Distributed Coordination)** | None in repository | `NOT IMPLEMENTED` | No Memorystore instance or VPC Serverless Connector configured in repo; live state `DEPLOYMENT NOT VERIFIED`. |
| **Cloud Pub/Sub (Async Workload / Telemetry Bus)** | None in repository | `NOT IMPLEMENTED` | No Pub/Sub topics/subscriptions provisioned in repo; live state `DEPLOYMENT NOT VERIFIED`. |
| **Cloud Monitoring Dashboards & Trace** | CS-IIME Monitoring API client (`server/csiime/capacityAndPlacementEngine.ts`) | `PARTIALLY IMPLEMENTED` | CS-IIME has a real GCP Monitoring adapter for Cloud Run metrics, but no CS-TAME traffic dashboards, alerts, or OpenTelemetry/Cloud Trace instrumentation exist. |

---

## 3. Security & Scalability Gaps Identified

1. **Untrusted Header Fallback (`server/sharedServices/rateLimiter.ts:36`)**: Falls back to raw `req.headers['x-tenant-id']`, allowing an attacker to spoof arbitrary tenant IDs to exhaust another tenant's rate-limit bucket or evade their own bucket.
2. **Quota Multiplication Under Horizontal Scaling**: With `maxScale: 50` on `curriculum-flow`, an in-memory limit of 240 RPM effectively permits up to **12,000 RPM** per tenant across replicas, and resets completely on container restart/cold start.
3. **No Distributed Concurrency Leases**: `AiGatewayTrafficController` tracks concurrency only in process memory; a multi-replica burst or hung request cannot be bounded globally.
4. **No Noisy-Neighbour Isolation**: One school running a 1,000-student CBT exam or bulk export can saturate the 10-connection `pg.Pool` per replica and starve all co-located schools on shared Cloud Run instances.
5. **No Server-Side Fair Workload Queue**: `src/services/jobQueueService.ts` is client-side mock code; no server-side multi-tenant priority queue with Deficit Round-Robin fairness, backpressure, or dead-letter handling exists.
6. **No Central Traffic Policy Authority or Admin API**: Limits are scattered as hardcoded defaults (`240`, `180`, `120`, `30`) across `server.ts`, `billingPaymentsServer.ts`, `messaging/routes.ts`, and `ai/capabilityRegistry.ts` with no unified policy hierarchy, suspension switch, or tenant visibility.
7. **Dedicated Instances Invisible to Traffic Governance**: Dedicated Cloud Run school instances (`dedicated_cloud_run_shared_project`, `dedicated_gcp_project`) have no central traffic policy evaluation or telemetry ingestion path.

---

## 4. Component Reuse, Adaptation & Replacement Plan

- **Reuse As-Is**:
  - `server/tenantTokenService.ts`, `server/db/tenantContext.ts`, `server/authorization/middleware.ts`, `server/authorization/applicationInstanceScope.ts` (authoritative identity & RLS context)
  - `server/ai/authAndEntitlement.ts` & `server/ai/usageMetering.ts` (AI entitlements & daily/monthly metering)
  - `server/domains/customDomainService.ts` & `server/csiime/capacityAndPlacementEngine.ts` (authoritative domain & placement registries)
- **Adapt & Integrate**:
  - `server/ai/rateLimiter.ts` & `server/ai/gatewayService.ts` → delegate real-time rate/concurrency enforcement & telemetry to CS-TAME while preserving existing interfaces and tests.
  - `server/sharedServices/rateLimiter.ts` → remove untrusted `x-tenant-id` header trust, reject/audit forged headers, and support CS-TAME distributed coordinator delegation.
  - `server/authorization/permissions.ts` → add `traffic.summary.read` and `traffic.policies.read` permissions.
  - `server.ts` → mount `/api/v1/server/traffic` and `/api/v1/server/admin/traffic`, wire CS-TAME into AI Gateway and pool telemetry.
- **Add New Authoritative Modules**:
  - `packages/shared-types/src/cstame.ts` (canonical typed contracts)
  - `src/db/migrations/060_cs_tame_traffic_governance.sql` (durable policies, distributed counters/leases, consumption, events, intelligence, background jobs, Forced RLS)
  - `server/cstame/*` (Central Governance Manager, Policy Engine, Distributed Coordinator [Redis RESP + PostgreSQL + Circuit Breaker], Application Traffic Router, Fair Workload Scheduler, Noisy-Neighbour Engine, Traffic Intelligence & Forecasting, Express Routers)
- **Retire / Isolate Obsolete Mock Path**:
  - Do not rely on `src/services/jobQueueService.ts` for server-side scheduling; authoritative background workload scheduling moves to `server/cstame/workloadScheduler.ts` backed by `control_plane.cs_tame_background_jobs`.
