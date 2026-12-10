# CS-SCME Durable Transactional Outbox & Crash-Recovery Architecture

## 1. Purpose and security motivation

Previously, `ScmePersistenceReliabilityQueue` buffered unpersisted CS-SCME security telemetry (`access_event`, `security_alert`, `dependency_access`, and governance metadata synchronization writes) exclusively in process memory (`Map`). While graceful shutdown handlers attempted to flush buffered entries during `SIGTERM`, abrupt termination (`SIGKILL`, container OOM/eviction, host failure, or concurrent PostgreSQL outage) permanently destroyed all in-memory records.

This remediation eliminates volatile in-memory queuing as the sole durable holder of any accepted security event. **PostgreSQL (`control_plane.scme_persistence_outbox`) is now the single authoritative durable queue** for CS-SCME security telemetry, alerts, audit records, and lifecycle governance events.

---

## 2. Explicit event durability state machine

Every CS-SCME security event transitions through strictly separated durability states (`ScmeEventDurabilityState` in `server/scme/scmeTypes.ts`):

| Durability State | Meaning | Crash Survival |
| --- | --- | --- |
| `created_in_memory` | Event object constructed inside Node.js; not yet committed to PostgreSQL. | **Volatile** (never acknowledged as durable) |
| `persisted_to_outbox` | Atomically committed into `control_plane.scme_persistence_outbox` inside PostgreSQL. | **Durable** (survives `SIGKILL`, container eviction, host failure) |
| `delivered` | Idempotently written to destination table(s) and acknowledged (`delivery_status = 'delivered'`). | **Durable & complete** |
| `rejected_db_unavailable` | PostgreSQL outbox commit failed; caller receives `SCME_OUTBOX_PERSISTENCE_FAILED` (HTTP 503). | **Fail-closed** (never silently buffered in RAM) |

---

## 3. PostgreSQL schema (Migration `080`)

Migration **`src/db/migrations/080_cs_scme_durable_transactional_outbox.sql`** creates two Supabase-compatible, Forced-RLS tables in `control_plane`:

1. **`control_plane.scme_persistence_outbox`**
   - Primary key: `event_id TEXT PRIMARY KEY`
   - Idempotency constraint: `dedup_key TEXT NOT NULL UNIQUE`
   - Classification & routing: `event_type`, `event_category` (`mandatory_security`, `security_audit`, `lifecycle_governance`, `operational_telemetry`), `schema_version`, `tenant_id`, `application_id`, `credential_external_id`, `correlation_id`, `causation_id`
   - Redacted payload: `sanitized_payload JSONB NOT NULL` (validated recursively by `assertSanitizedOutboxPayload()` prior to every insert)
   - Delivery & leasing columns: `delivery_status` (`pending`, `processing`, `retry_scheduled`, `delivered`, `failed_permanent`, `quarantined`), `attempt_count`, `max_attempts`, `last_attempt_at`, `next_retry_at`, `lease_owner`, `lease_expires_at`
   - Failure diagnostics: `last_failure_classification`, `last_failure_summary` (sanitized via `sanitizeFailureSummary()`)
   - Retention & archival: `delivered_at`, `quarantined_at`, `retention_expires_at`, `archived_at`, `archive_reference`, `created_at`, `updated_at`
   - Partial indexes tuned for `FOR UPDATE SKIP LOCKED` claim scans, expired lease reclamation, tenant-scoped inspection, and delivered-only retention sweeps.
   - Forced Row-Level Security (`ENABLE` + `FORCE ROW LEVEL SECURITY`) allowing verified control-plane contexts or strictly matching `app.current_tenant_id`.

2. **`control_plane.scme_dependency_access_dedup`**
   - Primary key: `event_id TEXT PRIMARY KEY`
   - Forced RLS matching `scme_persistence_outbox`.
   - Guarantees that if a worker crashes (`SIGKILL`) after incrementing `scme_credential_dependencies.access_count` and before marking the outbox row `delivered`, lease reclamation and re-delivery will **never** double-increment `access_count`.

---

## 4. Transactional outbox integration

Critical CS-SCME repository mutations (`saveCredentialRegistration`, `saveCredentialAndVersions`, `saveAccessPolicy`, `saveRotationPolicy`, `saveIntegration`, `saveApproval`, `markApprovalConsumed`, `saveDependency`) accept optional `outboxEvents?: ScmeOutboxEnqueueInput[]` and insert them on the **same `DatabaseClient` inside `inTransaction(...)`**.

- If the business write OR outbox insert fails mid-transaction, PostgreSQL rolls back **both** — eliminating phantom telemetry and split-brain state.
- Standalone durable security event methods (`recordAccessEventDurable`, `emitSecurityAlertDurable`, `issueApprovalDurable`, `createAccessPolicyDurable`, `createRotationPolicyDurable`, `registerIntegrationDurable`) commit durably to PostgreSQL before acknowledging acceptance and fail closed with `SCME_OUTBOX_PERSISTENCE_FAILED` (503) if PostgreSQL is unreachable.

---

## 5. Concurrency-safe delivery worker & Supavisor `:6543` compatibility

`ScmeDurableOutboxWorker` (`server/scme/durableOutboxWorker.ts`) is designed specifically for multi-replica Cloud Run deployments backed by **Supabase PostgreSQL via Supavisor Transaction Pooling (`:6543`)**:

- **Zero session state:** Never uses `pg_advisory_lock`, `SET SESSION`, `LISTEN`/`NOTIFY`, or session-scoped `PREPARE`.
- **Short atomic claim transaction:** Claims bounded batches in a single short CTE transaction using `SELECT ... FOR UPDATE SKIP LOCKED` + `UPDATE ... SET delivery_status = 'processing', lease_owner = $3, lease_expires_at = $4 RETURNING o.*`.
- **Lease-based crash recovery:** If a worker is killed with `SIGKILL` mid-delivery, its lease expires after `SCME_OUTBOX_LEASE_DURATION_MS` (default 30,000 ms) and any surviving or newly booted instance reclaims the row via `reclaimExpiredOutboxLeases()`.
- **Idempotent destination writes:**
  - `scme_access_events`: `ON CONFLICT (id) DO NOTHING`
  - `scme_security_alerts`: `ON CONFLICT (external_id) DO NOTHING`
  - `scme_dependency_access_dedup`: atomic insert check inside transaction before incrementing `access_count`
  - `scme_approvals`, `scme_access_policies`, `scme_rotation_policies`, `scme_integrations`: deterministic UUID upsert / conflict-safe mutations.

---

## 6. Failure classification, quarantine & retention safety

`classifyOutboxFailure()` categorizes every delivery error into one of 9 explicit classifications:

| Classification | Retryable | Outcome |
| --- | --- | --- |
| `db_connection_transient` | Yes | Exponential backoff + jitter -> `quarantined` on attempt exhaustion |
| `transaction_failure` | Yes | Exponential backoff + jitter -> `quarantined` on attempt exhaustion |
| `destination_failure` | Yes | Exponential backoff + jitter -> `quarantined` on attempt exhaustion |
| `lease_expired` | Yes | Reclaimed automatically -> `retry_scheduled` (or `quarantined` if exhausted) |
| `permanent_validation` | No | Immediate `failed_permanent` (no wasted retries) |
| `invalid_payload` | No | Immediate `failed_permanent` |
| `permission_denied` | No | Immediate `failed_permanent` |
| `schema_mismatch` | No | Immediate `failed_permanent` |
| `idempotency_conflict` | No | Immediate `failed_permanent` |

**Retention invariant:** `purgeExpiredDeliveredOutboxEvents()` strictly filters `WHERE delivery_status = 'delivered' AND retention_expires_at <= $1`. It **never** deletes `pending`, `processing`, `retry_scheduled`, `quarantined`, or `failed_permanent` records.

---

## 7. Secret leakage prevention

- `assertSanitizedOutboxPayload()` recursively inspects every outbox payload before insert and rejects prohibited credential keys (`secretValue`, `replacementSecretValue`, `clientSecret`, `dbPassword`, `privateKey`, `password`, `token`, etc.) and secret/URI/PEM/JWT patterns.
- `sanitizeFailureSummary()` strips PostgreSQL URIs (`postgres://...`), Bearer tokens, PEM private keys, API key prefixes (`sk_live_`, `sk_test_`, `rk_live_`, `ghp_`, `AIza`, etc.), JWTs, and raw SQL statements before persisting diagnostics or exposing health metrics.

---

## 8. Startup crash recovery, readiness & operator endpoints

On every application boot (`ScmeService.initialize()`):
1. Verifies PostgreSQL connectivity, SCME schema tables (including `control_plane.scme_persistence_outbox` and `control_plane.scme_dependency_access_dedup`), and migration `80`.
2. Hydrates authoritative registry state from PostgreSQL.
3. Executes `ScmeDurableOutboxWorker.recoverOnStartup()` — reclaiming abandoned expired leases, discovering pending durable backlog, running bounded initial delivery passes, and starting background polling when enabled.

### Operator endpoints (`server/scme/scmeRoutes.ts`)

| Endpoint | Required Permission | Purpose |
| --- | --- | --- |
| `GET /api/v1/scme/readiness` | Health / Readiness probe | Live PostgreSQL, schema, outbox metrics, and backlog threshold check (`not_ready` on DB outage, `degraded` on quarantine/warning backlog) |
| `GET /api/v1/scme/persistence-health` | `scme.audit.read` | Authoritative `ScmePersistenceHealthReport` including `durabilityMode` and live `outboxMetrics` (`pendingCount`, `processingCount`, `retryScheduledCount`, `deliveredCount`, `quarantinedCount`, `failedPermanentCount`, `oldestPendingAgeMs`, `backlogGrowthRatePerMin`, `backlogThresholdStatus`, `expiredLeaseReclaimedTotal`, `outboxPersistenceErrors`, `workerHeartbeatAt`, `lastSuccessfulDeliveryAt`) |
| `GET /api/v1/scme/persistence/outbox` | `scme.audit.read` | Inspect durable outbox rows filtered by `status` and `tenantId` |
| `POST /api/v1/scme/persistence/recover` | `scme.credentials.manage` | Operator-triggered lease reclamation, release of scheduled/quarantined rows for immediate retry, and bounded drain |
| `POST /api/v1/scme/persistence/outbox/purge` | `scme.credentials.manage` | Controlled archival tagging & retention cleanup of expired `delivered` rows only |

---

## 9. Runtime configuration variables (`server/scme/scmeConfig.ts`)

| Environment Variable | Default | Purpose |
| --- | --- | --- |
| `SCME_DURABLE_OUTBOX_ENABLED` | `true` | Enables background polling delivery worker on startup |
| `SCME_OUTBOX_POLL_INTERVAL_MS` | `2000` | Worker polling interval in ms |
| `SCME_OUTBOX_BATCH_SIZE` | `25` | Max rows claimed per `FOR UPDATE SKIP LOCKED` pass |
| `SCME_OUTBOX_LEASE_DURATION_MS` | `30000` | Lease TTL before abandoned processing rows are reclaimed |
| `SCME_OUTBOX_MAX_ATTEMPTS` | `8` | Retry attempts before transitioning to `quarantined` |
| `SCME_OUTBOX_BASE_BACKOFF_MS` | `250` | Initial exponential backoff base delay |
| `SCME_OUTBOX_MAX_BACKOFF_MS` | `60000` | Maximum exponential backoff delay |
| `SCME_OUTBOX_DELIVERED_RETENTION_DAYS` | `90` | Retention period for `delivered` outbox rows prior to eligible purge |
| `SCME_OUTBOX_BACKLOG_WARNING_THRESHOLD` | `100` | Pending backlog threshold triggering `warning` / degraded health |
| `SCME_OUTBOX_BACKLOG_CRITICAL_THRESHOLD` | `500` | Pending backlog threshold triggering `critical` alert status |
| `SCME_OUTBOX_OLDEST_PENDING_WARNING_MS` | `60000` | Oldest pending event age threshold triggering `warning` |

---

## 10. Operator recovery runbook

1. **Inspect outbox health:** Query `GET /api/v1/scme/persistence-health` and review `outboxMetrics.quarantinedCount`, `failedPermanentCount`, `oldestPendingAgeMs`, and `databaseReachable`.
2. **Inspect failed/quarantined items:** Query `GET /api/v1/scme/persistence/outbox?status=quarantined,failed_permanent` to examine sanitized `lastFailureClassification` and `lastFailureSummary`.
3. **Remediate root cause** (e.g., Supabase connectivity, RLS grant, or upstream schema migration `080`).
4. **Trigger controlled replay:** Invoke `POST /api/v1/scme/persistence/recover` with `{ "includeQuarantined": true }` to reclaim expired leases and re-drive quarantined records idempotently.
5. **Periodic retention housekeeping:** Invoke `POST /api/v1/scme/persistence/outbox/purge` with an optional `archiveReference` to prune expired `delivered` rows without ever touching unresolved security events.
