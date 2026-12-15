# WP6 Database Persistence Report

- **Repository**: `beresdowds-afk/CurriculumServer-`
- **Database Policy**: Supabase PostgreSQL default for SaaS shared/multi-tenant deployments; Cloud SQL PostgreSQL supported for dedicated/enterprise standalone deployments (authoritative `selectDatabaseProviderForDeployment` in `server/db/adapters/databaseAdapter.ts`)
- **Migration Version**: `083_durable_engine_state_and_idempotency.sql` (`83` total deterministic migrations, `supabaseCompatible: true`)

---

## 1. Migration `083` Schema & Security Architecture

`src/db/migrations/083_durable_engine_state_and_idempotency.sql` is strictly additive, forward-only, non-transactional at the top level (compatible with the engine's advisory-locked runner), and free of Cloud SQL-only extensions or superuser DDL.

### Tables Added
1. **`control_plane.durable_engine_states`**
   - Primary key: `(engine_name, tenant_scope, state_key)`
   - Columns: `payload_json JSONB NOT NULL`, `payload_sha256 CHAR(64) NOT NULL`, `version BIGINT NOT NULL DEFAULT 1`, `updated_by TEXT NOT NULL`, `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`, `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
   - Secondary index: `(engine_name, updated_at DESC)` for operational inspection and listing.
2. **`control_plane.durable_idempotency_records`**
   - Primary key: `(engine_name, tenant_scope, idempotency_key)`
   - Columns: `request_hash CHAR(64) NOT NULL`, `result_payload JSONB NOT NULL`, `call_count INTEGER NOT NULL DEFAULT 1`, `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`, `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`, `expires_at TIMESTAMPTZ`
   - Secondary index: `(expires_at) WHERE expires_at IS NOT NULL`.

### Row-Level Security & Least-Privilege Isolation
- Both tables enforce `ALTER TABLE ... ENABLE ROW LEVEL SECURITY` and `ALTER TABLE ... FORCE ROW LEVEL SECURITY`.
- RLS policies require `production.is_verified_control_plane_context()` and either `production.is_platform_admin_context()` or `tenant_scope = production.current_tenant_id()`.
- `REVOKE ALL ON TABLE ... FROM PUBLIC` plus explicit `REVOKE ALL` from `anon` and `authenticated` roles when present (Supabase defense-in-depth).

---

## 2. Shared Authoritative Repository (`server/db/durableEngineStateRepository.ts`)

All 6 newly migrated engines share one authoritative repository (`DurableEngineStateRepository`) that wraps every operation in `withAuthorizedPostgresTransaction` (applying signed PostgreSQL authorization context via `production.apply_authorization_context`):

- **CRUD & Optimistic Concurrency**:
  - `createState(engineName, stateKey, payload, options)` — throws `DurableStateConflictError('STATE_ALREADY_EXISTS', 409)` on duplicate key.
  - `readState<T>(engineName, stateKey, options)` — returns typed snapshot with `version` and `payloadSha256`.
  - `updateState(engineName, stateKey, payload, expectedVersion, options)` — enforces optimistic lock `WHERE version = $expectedVersion`; throws `DurableStateConflictError('VERSION_CONFLICT', 409)` on concurrent write conflict.
  - `upsertSnapshot` & `saveSnapshotsAtomic` — atomic multi-key batch commits within one PostgreSQL transaction; any mid-batch failure executes `ROLLBACK` so zero partial state persists.
  - `deleteState` & `listStates` — tenant-scoped deletion and listing.
- **Transactional Idempotency**:
  - `executeIdempotent` — inserts or replays idempotency records with SHA-256 request fingerprint verification; conflicting fingerprints for the same key fail closed with `DurableStateConflictError('IDEMPOTENCY_CONFLICT', 409)`.
- **Tenant Isolation Enforcement**:
  - Cross-tenant reads/writes and non-admin access to `__control_plane__` fail closed with `DurableStateAccessError` (`403`) before touching SQL rows, backed by PostgreSQL `FORCE ROW LEVEL SECURITY`.
- **Error Mapping (`server/security/httpErrorMapper.ts`)**:
  - `DurableStateConflictError` -> HTTP `409`
  - `DurableStateAccessError` -> HTTP `403`
  - `DatabaseFailure('unavailable' | 'timeout')` -> HTTP `503` with safe non-leaking message (`SAFE_DURABLE_PERSISTENCE_CLIENT_MESSAGE`).

---

## 3. Engine Migration Matrix (All 7 Core Engines)

| # | Engine | PostgreSQL Table / Keys | Production Local Disk Fallback | Server Startup & Shutdown Wiring | Restart Recovery Verified |
|---|---|---|---|---|---|
| 1 | `CommercialPlatformEngine` | `control_plane.durable_engine_states` (`commercial_platform_engine` / `state_snapshot`) | Disabled (fail-closed HTTP `503` if unattached) | Attached, hydrated on startup, flushed on shutdown | PASS (`wp6DurablePersistence.test.ts`) |
| 2 | `BillingRemediationEngine` | `control_plane.durable_engine_states` (`billing_remediation_engine` / `state_snapshot`) | Disabled (fail-closed HTTP `503` if unattached) | Attached, hydrated on startup, flushed on shutdown | PASS (`wp6DurablePersistence.test.ts`) |
| 3 | `PaygServiceBillingEngine` | `control_plane.durable_engine_states` (`payg_service_billing_engine` / `state_snapshot`) | Disabled (fail-closed HTTP `503` if unattached) | Attached, hydrated on startup, flushed on shutdown | PASS (`wp6DurablePersistence.test.ts`) |
| 4 | `ProductionHardeningEngine` | `durable_engine_states` + `durable_idempotency_records` (`production_hardening_engine`) | Disabled (fail-closed HTTP `503` if unattached) | Attached, hydrated on startup, flushed on shutdown | PASS (`wp6DurablePersistence.test.ts`) |
| 5 | `InstanceLifecycleManager` | `control_plane.durable_engine_states` (`instance_lifecycle_manager` / 4 atomic keys) | Disabled (fail-closed HTTP `503` if unattached) | Attached, hydrated on startup, flushed on shutdown | PASS (`wp6DurablePersistence.test.ts`) |
| 6 | `ServerAcademicPersistenceEngine` | `control_plane.durable_engine_states` (`server_academic_persistence_engine` / 7 atomic keys) | Disabled (fail-closed HTTP `503` if unattached) | Attached, hydrated on startup, flushed on shutdown | PASS (`wp6DurablePersistence.test.ts`) |
| 7 | `ServerAuditLedger` | Existing `PostgresAuditRepository` (`control_plane.audit_ledger`) | Disabled (fail-closed HTTP `503` if unattached) | Previously wired in `server.ts`, preserved | PASS (`wp6DurablePersistence.test.ts`) |

---

## 4. Verification Status & Honest Boundary

- **Offline Automated Verification (`PASS`)**:
  - `npm run test:migrations:static`: `PASS` (`83` migrations, `highestVersion: 83`, `supabaseCompatible: true`).
  - `server/wp6DurablePersistence.test.ts`: `5/5 PASS` against a strict transactional PostgreSQL pool double enforcing `BEGIN`/`COMMIT`/`ROLLBACK`, signed authorization context checks, optimistic locking, idempotency conflict detection, and zero local disk writes in `NODE_ENV=production`.
- **Live PostgreSQL Verification (`NOT_VERIFIED`)**:
  - Live execution of `npm run db:migrate`, `npm run db:migrate:status`, and `npm run test:postgres:acceptance` against a real PostgreSQL 16 instance (Supabase default / Cloud SQL standalone) was not possible in this offline environment (`psql`, `postgres`, and live `DATABASE_URL` are absent).
