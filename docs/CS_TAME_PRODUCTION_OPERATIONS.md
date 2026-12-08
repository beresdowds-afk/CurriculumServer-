# CS-TAME Production Operations & Traffic Governance Architecture

**Target GCP Project:** `curious-subject-477114-e4` (`797788066041`)  
**Primary Region:** `europe-west1`  
**Primary Backend Service:** `unified-backend` (`backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com`)

---

## 1. Authoritative Request-Path Governance Pipeline

Every `/api/*` request entering `unified-backend` passes through `createAuthoritativeCsTameGatewayMiddleware` (`server/cstame/requestPathMiddleware.ts`) before any route handler, database query, or AI/provider invocation executes:

1. **Authentication & Identity Resolution:** Extracts verified caller identity exclusively from `req.trustedTenantContext` or server-signed Bearer tokens (`ServerTenantTokenService.verifyTenantToken`). Unauthenticated traffic is isolated into an IP-scoped bucket (`unauthenticated-ip-*`) and never assigned a tenant identity.
2. **Forged Tenant Identity Rejection:** Any mismatch between a verified tenant principal and caller-supplied `x-tenant-id`, `?tenantId=`, or `body.tenantId` is rejected immediately with `HTTP 403 FORGED_TENANT_IDENTITY` and logged as a critical audit event.
3. **Deterministic Workload Classification (12 classes):** Routes are classified into `health_probe`, `security_admin`, `provisioning_operation`, `financial_operation`, `ai_expensive`, `auth_login`, `database_heavy`, `public_read`, `standard_write`, `lightweight_read`, `background_worker`, and `internal_service` with explicit capacity weights (`1`–`5`), estimated DB connections, execution timeout bounds, and fail-closed policies.
4. **Cloud SQL Connection Admission Control:** Before DB-intensive workloads proceed, `CsTameCloudSqlTelemetryService.evaluateDatabaseAdmission()` checks live replica `pg.Pool` saturation and aggregate `pg_stat_activity` backend utilization against the cluster connection budget.
5. **Distributed Coordination & TTL Leases:** Weighted sliding-window rate limits and TTL-protected concurrency leases are enforced atomically in PostgreSQL (`control_plane.cs_tame_rate_limit_windows`, `control_plane.cs_tame_concurrency_leases`) or Memorystore for Redis (`CSTAME_REDIS_URL`). Long-running AI/provisioning requests renew leases via heartbeat, and crashed replicas' leases expire and are reaped automatically.
6. **Production Fail-Closed Guarantee:** When `NODE_ENV=production` or `CSTAME_REQUIRE_DISTRIBUTED_COORDINATOR=true`, process-local in-memory coordination is forbidden. During coordinator outages, security-critical operations (`auth_login`, `security_admin`, `financial_operation`, `provisioning_operation`, `ai_expensive`) fail closed (`HTTP 503 DISTRIBUTED_LIMITER_UNAVAILABLE`), while non-critical reads degrade to strict bounded emergency caps (never unlimited).

---

## 2. Cloud SQL Connection Capacity Model & Sizing

CS-TAME enforces the mathematical cluster safety invariant across all Cloud Run replicas:

```text
(unified_backend_max_instances * PG_POOL_MAX)
  + CSTAME_WORKER_DB_CONNECTIONS
  + CSTAME_MIGRATION_DB_CONNECTIONS
  + CSTAME_ADMIN_DB_CONNECTIONS
  <= CSTAME_CLOUD_SQL_MAX_CONNECTIONS - CSTAME_CLOUD_SQL_RESERVED_HEADROOM
```

### Default Production Allocation (`deploy/cloud-run/unified-backend-service.yaml`)

| Parameter | Value | Calculation |
|---|---:|---|
| Cloud SQL `max_connections` (`CSTAME_CLOUD_SQL_MAX_CONNECTIONS`) | `100` | Instance limit |
| Reserved operational headroom (`CSTAME_CLOUD_SQL_RESERVED_HEADROOM`) | `15` | Superuser, failover, monitoring |
| Available application connections | `85` | `100 - 15` |
| `unified-backend` max Cloud Run replicas (`maxScale`) | `20` | Autoscaling ceiling |
| Per-replica PostgreSQL pool cap (`PG_POOL_MAX`) | `4` | `20 * 4 = 80` max app connections |
| Migration + Admin reserved connections | `4` | `2 + 2` |
| **Total Potential Connections** | **`84`** | **`84 <= 85` (Safe, +1 surplus)** |

Live telemetry (`GET /api/v1/server/admin/traffic/cloudsql/telemetry`) strictly separates:
- **Configured pool max** (`PG_POOL_MAX`) vs **actual live `pg.Pool` counters** (`totalCount`, `idleCount`, `activeCount`, `waitingCount`, acquisition wait `p50`/`p95`/`max`, timeouts, failures).
- **Aggregate PostgreSQL backends** (`SHOW max_connections` + `pg_stat_activity` grouped by state and `application_name`, or Cloud Monitoring `num_backends`; reports `source: "unavailable"` instead of fabricating zeros when unreachable).

---

## 3. Canonical Configuration & BigQuery Billing Export

### Canonical Environment Variables

| Variable | Purpose | Validation Rule |
|---|---|---|
| `GCP_BILLING_PROJECT_ID` | Billed GCP project ID (`curious-subject-477114-e4`) | Valid GCP project ID (never a billing account ID) |
| `GCP_BILLING_ACCOUNT_ID` | Cloud Billing account (`XXXXXX-XXXXXX-XXXXXX`) | Strict 18-hex hyphenated pattern; rejected if equal to project ID |
| `GCP_BILLING_EXPORT_PROJECT_ID` | Project hosting the BigQuery export dataset | Valid GCP project ID |
| `GCP_BILLING_EXPORT_DATASET` | BigQuery dataset name | `[A-Za-z0-9_]{1,128}` |
| `GCP_BILLING_EXPORT_TABLE` | Standard or Detailed billing export table | `[A-Za-z0-9_]{1,128}` |
| `GCP_BILLING_EXPORT_LOCATION` | BigQuery dataset region (`EU`, `US`, `europe-west1`) | Must match dataset location |
| `GCP_BILLING_INGESTION_SCHEDULE` | Incremental ingestion schedule (default `0 */6 * * *`) | 5-field cron |
| `CSTAME_COST_ATTRIBUTION_WEIGHTS` | Shared-cost telemetry weights JSON | Non-negative `requests`, `dbWorkload`, `aiTokens`, `storage` summing to `1.0` |

Legacy `GCP_BILLING_BQ_PROJECT_ID`, `GCP_BILLING_BQ_DATASET`, and `GCP_BILLING_BQ_TABLE` emit deprecation warnings when used alone and fail startup validation if they conflict with canonical variables.

### BigQuery Billing Setup & Verification Steps (Live GCP)

1. In Google Cloud Console -> **Billing** -> **Billing export**, enable **Detailed usage cost** (or Standard usage cost) to a BigQuery dataset in `EU` / `europe-west1`.
2. Wait for Google Cloud Billing to create and populate the export table (`numRows > 0`). CS-TAME refuses to mark an empty table operational.
3. Grant `backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` least-privilege read access (see IAM Matrix below).
4. Set canonical `GCP_BILLING_*` variables on `unified-backend` and invoke:
   - `POST /api/v1/server/admin/traffic/billing/validate`
   - `POST /api/v1/server/admin/traffic/billing/ingest`
   - `GET /api/v1/server/admin/traffic/billing/attribution?billingPeriod=YYYY-MM`

### 4-Category Transparent Cost Attribution

- **`direct_tenant`**: Actual GCP billed line items matched via verified tenant labels (`cs_verified_tenant_id`).
- **`shared_infrastructure`**: Shared Cloud Run / Cloud SQL / Vertex AI / GCS spend allocated via measured CS-TAME telemetry weights, explicitly labeled as an estimate (never presented as direct GCP billing).
- **`platform_overhead`**: Cloud Build, Artifact Registry, Cloud DNS, Cloud Monitoring, Cloud Logging, Secret Manager, IAM.
- **`unallocated`**: Unclassified or zero-telemetry remainder so total reconciled spend always equals exact GCP net billed cost (`reconciliationDelta === 0`).

---

## 4. Service Identity & Least-Privilege IAM Matrix

| Service / Role | Service Account | Required GCP IAM Roles | Prohibited Permissions |
|---|---|---|---|
| `unified-backend` | `backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | `roles/cloudsql.client`, `roles/secretmanager.secretAccessor` (scoped secrets), `roles/bigquery.jobUser` (export project), `roles/bigquery.dataViewer` (billing export dataset ONLY), `roles/monitoring.viewer` (optional Cloud SQL metric probe), `roles/iam.serviceAccountTokenCreator` (on dedicated Gemini SA `ais-gemini-key-896645ef4fc7445@797788066041.iam.gserviceaccount.com`) | No `roles/owner`, no `roles/editor`, no `roles/bigquery.admin`, no `roles/cloudsql.admin`, no direct `roles/aiplatform.*`, no Billing Account write roles |
| Dedicated Gemini AI Target (impersonated) | `ais-gemini-key-896645ef4fc7445@797788066041.iam.gserviceaccount.com` | `roles/aiplatform.user` (impersonated exclusively by `backend-runtime` via `roles/iam.serviceAccountTokenCreator`; never attached to Cloud Run) | No `roles/aiplatform.admin`, no `roles/aiplatform.expressUser`, no Cloud SQL/Secret/Billing/IAM admin roles, zero static keys |
| `curriculum-server` | `cs-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | Frontend runtime only (`roles/logging.logWriter`, `roles/monitoring.metricWriter`; zero direct Cloud SQL, AI, secret, or BigQuery billing access) | No DB/AI/Secret/Billing/IAM admin roles |
| `curriculum-flow` | `cf-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | Frontend runtime only (`roles/logging.logWriter`, `roles/monitoring.metricWriter`; zero direct Cloud SQL, AI, secret, or BigQuery billing access) | No DB/AI/Secret/Billing/IAM admin roles |
| PostgreSQL Runtime Role | `curriculum_runtime` (`NOSUPERUSER`, `NOBYPASSRLS`) | DML on `control_plane.cs_tame_*` tables governed by `ENABLE + FORCE ROW LEVEL SECURITY` | Cannot bypass RLS, cannot alter schema, cannot read `control_plane.authorization_context_keys` |

---

## 5. Admin Observability Endpoints & Alert Runbook

All endpoints below require verified `super_admin` authentication under `/api/v1/server/admin/traffic/*`:

- `GET /overview` — Platform concurrency, coordinator health, rejection totals, latency percentiles.
- `GET /cloudsql/telemetry` — Live `pg.Pool` metrics, `pg_stat_activity` backend breakdown, capacity budget.
- `GET /fairness` — Per-tenant admission shares and **Jain's Fairness Index** under contention.
- `GET /alerts` — Real-time evaluation of all 10 production alert conditions:
  1. `TENANT_RATE_LIMIT_VIOLATIONS` — Inspect top rejected tenants via `GET /events?eventType=rate_limit_exceeded`; verify whether legitimate surge requires policy upgrade or abuse requires suspension.
  2. `GLOBAL_CAPACITY_EXHAUSTION` — Check Cloud Run replica count and concurrency; verify no runaway workload class.
  3. `DISTRIBUTED_COORDINATOR_FAILURE` — Inspect PostgreSQL / Memorystore reachability immediately; security-critical endpoints fail closed until restored.
  4. `STALE_LEASES_DETECTED` — Check Cloud Run logs for OOMKills or request timeouts causing abrupt replica termination.
  5. `CLOUD_SQL_SATURATION` — Inspect `GET /cloudsql/telemetry` (`idleInTransactionBackends`, `waitingCount`, `byApplication`); reduce `PG_POOL_MAX` or increase Cloud SQL tier before raising `maxScale`.
  6. `UNFAIR_WORKLOAD_DISTRIBUTION` — Inspect `GET /fairness`; review high-weight tenants (`ai_expensive`, `database_heavy`) and per-tenant quota overrides.
  7. `QUEUE_ACCUMULATION` — Inspect `GET /jobs?status=dead_lettered`; verify worker health and retry backoff.
  8. `BIGQUERY_INGESTION_FAILURE` — Check `GET /billing/status` and BigQuery IAM (`bigquery.jobUser` + `bigquery.dataViewer`).
  9. `BILLING_EXPORT_STALE` — Confirm Google Cloud Billing export job is active in GCP Console and ingestion cron is running.
  10. `COST_ATTRIBUTION_GAP` — Run `POST /billing/validate`; verify canonical `GCP_BILLING_EXPORT_*` variables and non-zero export rows.
- `GET /config/validation` — Startup configuration schema, conflict checks, and deprecation warnings.
- `GET /readiness` — Honest `PRODUCTION_READY` vs `NOT_PRODUCTION_READY` verdict with explicit blocking items.

---

## 6. Database Migration Rollout

Apply forward-only Migration `062_cs_tame_distributed_governance_and_billing.sql` via `npm run db:migrate` using the dedicated migration role (`MIGRATION_DATABASE_URL`) before deploying updated `unified-backend` revisions. All new tables (`cs_tame_billing_cost_records`, `cs_tame_cloudsql_telemetry_snapshots`, `cs_tame_governance_audit`) enforce `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY`.
