# Global Cloud SQL Connection Budget (`CS-PROD-09`)

> **Repository**: `beresdowds-afk/CurriculumServer-`  
> **GCP Project**: `curious-subject-477114-e4` (Project Number `797788066041`) | **Region**: `europe-west1`  
> **Target Instance**: `curriculum-postgres-primary` (proposed tier `db-custom-2-8192` — **requires live confirmation**)  
> **Software Model & Simulation Status**: `IMPLEMENTED AND INTEGRATION TESTED` (`server/cstame/globalCloudSqlConnectionGovernance.ts`, `server/cstame/globalCloudSqlConnectionGovernance.test.ts`)  
> **Live Cloud SQL Parameter Confirmation & Saturation Drill Status**: `NOT EXECUTED` (`BLOCKED BY BILLING` — `L3-GATE-05`)

---

## 1. Global Budget Invariant

Authoritative baseline defined in `DEFAULT_GLOBAL_CLOUD_SQL_BUDGET_CONFIG` (`server/cstame/globalCloudSqlConnectionGovernance.ts`):

| Budget Component | Connections | Notes |
|---|---:|---|
| Cloud SQL `max_connections` (proposed baseline) | `200` | Requires live `SHOW max_connections` confirmation |
| Less: Superuser & HA Replication Reserve | `-15` | `superuser_reserved_connections` + standby replication slots |
| Less: Failover & Recovery Reserve | `-25` | Headroom during Cloud SQL regional failover / reconnection storms |
| **Safe Global Application Budget** | **`160`** | Hard ceiling enforced by `GlobalCloudSqlConnectionGovernor` |
| **Aggregate Maximum Demand (All 7 Workloads)** | **`150`** | Strictly `<= 160` |
| **Unallocated Safety Margin** | **`10`** | Prevents combined Cloud Run autoscaling from exhausting PostgreSQL |

---

## 2. Per-Workload Connection Allocation Matrix

Every workload in Curriculum Server is explicitly budgeted and mapped to its preserved runtime identity:

| Workload (`serviceId`) | Role | Direct DB Access? | Max Instances | `PG_POOL_MAX` / Instance | Max Concurrent Reqs / Instance | Hard Ceiling | Priority Weight | Runtime Identity |
|---|---|---|---:|---:|---:|---:|---:|---|
| `curriculum-server` | `frontend_ssr_proxy` | **No** | `10` | `0` | `80` | `0` | `1` | `cs-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` |
| `curriculum-flow` | `frontend_ssr_proxy` | **No** | `15` | `0` | `80` | `0` | `1` | `cf-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` |
| `unified-backend` | `core_api` | **Yes** | `10` | `10` | `40` | `100` | `10` | `backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` |
| `curriculum-provisioning-agent` | `provisioning_control_plane` | **Yes** | `2` | `5` | `10` | `10` | `6` | `provisioning-agent-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` |
| `background-workers` | `worker` | **Yes** | `4` | `6` | `8` | `24` | `4` | `backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` |
| `migration-processes` | `migration` | **Yes** | `1` | `6` | `1` | `6` | `8` | `curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com` |
| `administrative-access` | `admin` | **Yes** | `1` | `10` | `4` | `10` | `10` | `breakglass-dba-restricted` |
| **Total Aggregate Maximum Demand** | | | | | | **`150`** | | **`<= 160` Safe Budget (`+10` Margin)** |

**Architecture Enforcement**:
- `curriculum-server` and `curriculum-flow` MUST NEVER hold direct PostgreSQL credentials or connection pools (`directPostgresAccess: false`); all database-backed API traffic flows exclusively through `unified-backend`.
- `validateGlobalCloudSqlBudget()` fails closed if any service's `maxCloudRunInstances * poolMaxPerInstance` exceeds its `hardCeilingConnections`, if a non-DB frontend declares non-zero pool capacity, or if aggregate demand exceeds `safeGlobalApplicationBudget`.

---

## 3. Runtime Protection Controls (`GlobalCloudSqlConnectionGovernor`)

| Control | Threshold / Mechanism | Behavior |
|---|---|---|
| **Saturation State Machine** | `NORMAL` (< 75%), `ELEVATED` (75–89%), `CRITICAL` (90–99%), `EXHAUSTED` (100%), `FAILOVER_RECOVERY` | Progressively sheds lower-priority `background-workers` first while protecting `unified-backend`, `migration-processes`, and `administrative-access` |
| **Single-Tenant Fairness Cap Under Pressure** | `maxSingleTenantShareUnderPressurePct = 30%` | When state is `ELEVATED` or `CRITICAL`, no single tenant may consume > 30% of active DB connections, preventing noisy-neighbour DB exhaustion |
| **Migration Slot Protection** | Dedicated `6`-connection serialized slot | Protects advisory-locked migrations (`server/db/migrations.ts`) from being starved by API traffic while capping migrations to a single concurrent runner |
| **Failover Recovery Ramp-Up** | Controlled stepped admission during `FAILOVER_RECOVERY` | Prevents post-failover reconnection storms by ramping allowed capacity gradually until Cloud SQL standby promotion stabilizes |
| **Leak & Stale Idle Detection** | `leakIdleInTxThresholdMs = 30,000ms`; `staleIdleConnectionThresholdMs = 300,000ms` | Identifies leaked `idle_in_transaction` sessions and stale idle handles, emitting structured operational alerts for pool eviction |

---

## 4. Level 2 Simulation Coverage (`globalCloudSqlConnectionGovernance.test.ts`)

All 7 required operational scenarios are implemented and integration-tested locally:
1. Multi-service concurrent scaling within global cap (`150 <= 160`).
2. Background worker spikes shed before starving `unified-backend` core API traffic.
3. Global connection exhaustion triggers deterministic fail-closed rejection and `EXHAUSTED` operational alerts.
4. Connection leak detection (`idle_in_transaction > 30s`) & stale idle pool recovery.
5. Database failover recovery ramp-up throttling reconnection storms.
6. Migration activity under live API load preserving dedicated 6-connection advisory-locked slot.
7. Tenant fairness cap (`<= 30%`) under constrained database capacity.

---

## 5. Parameters Explicitly Requiring Live GCP Confirmation (`L3-GATE-05`)

Every parameter below is tracked programmatically in `DEFAULT_GLOBAL_CLOUD_SQL_BUDGET_CONFIG.parametersRequiringLiveConfirmation` and MUST be confirmed on live Cloud SQL before production go-live:

1. Live Cloud SQL instance machine tier and `SHOW max_connections` value on `curriculum-postgres-primary`.
2. Live `superuser_reserved_connections` and HA standby replication slot connection overhead.
3. Live Cloud Run `--max-instances` and `--concurrency` flags across all deployed services in `europe-west1`.
4. Live `PG_POOL_MAX` environment variable across `unified-backend`, `curriculum-provisioning-agent`, and worker Cloud Run revisions.
5. Whether PgBouncer / Cloud SQL Auth Proxy pooling is deployed in front of Cloud SQL.
