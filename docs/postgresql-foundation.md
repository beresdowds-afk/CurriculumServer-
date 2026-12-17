# PostgreSQL & Supabase Database Architecture Foundation

## Status and scope

### Governing Database Provider Policy

1. **Supabase — Primary Shared Database Provider:**
   - **Supabase PostgreSQL** is the central and default PostgreSQL provider for Curriculum Server shared database deployments.
   - Shared platform data and shared school database arrangements must use Supabase.
   - School-level data isolation may be implemented through the approved Supabase database-isolation architecture, explicitly distinguishing three separate isolation models:
     - **Shared-schema isolation:** Multiple schools share schemas within a central Supabase database with enforced tenant boundaries (PostgreSQL Forced Row-Level Security and verified tenant context).
     - **Separate databases:** A school is allocated a dedicated logical PostgreSQL database within a Supabase deployment arrangement rather than sharing tables/schemas with other schools.
     - **Separate Supabase projects:** A school or school group is allocated its own dedicated Supabase project with independent project boundaries, compute, and credentials.
2. **Google Cloud SQL — Standalone Database Provider:**
   - Existing **Google Cloud SQL** provisioning capability is **retained** and must not be removed merely because Supabase is the default shared provider.
   - Cloud SQL is an approved alternative provider for **standalone or dedicated database deployments**, including customer-owned GCP projects, independent deployments, or other approved deployment arrangements requiring standalone database infrastructure.
   - Cloud SQL must **not** be provisioned automatically for a school or deployment assigned to Supabase.
3. **Provisioning Governance:**
   - Database-provider selection must follow the approved school or deployment architecture.
   - The provisioning orchestrator must distinguish both the selected database provider (`Supabase` vs `Google Cloud SQL`) and its isolation model (shared-schema isolation, separate database, separate Supabase project, or standalone Cloud SQL instance).
   - Each school deployment must have an identifiable database provider, isolation arrangement, and ownership record.

### Implementation Status & Preserved Architectural Boundaries

This policy statement defines the governing architecture; updating policy documentation does **not** by itself mean that every isolation model or provider orchestration path is operationally deployed in live infrastructure. Current code targets **PostgreSQL 17** with full standard PostgreSQL portability through the existing Node.js `pg` (`PostgresRuntime`) driver and maintains the following mandatory boundaries:

1. **Standard PostgreSQL portability:** All database access uses standard `pg.Pool` (`server/db/postgres.ts`). The Supabase JavaScript client SDK (`@supabase/supabase-js`) is intentionally **not** used for server-side database access.
2. **Central IAM remains authoritative:** Supabase Auth is **not** enabled or used to replace Curriculum Server Central IAM, platform administrator authorization, or tenant RBAC.
3. **CS-SCME remains authoritative:** All credential lifecycle management, Secret Manager storage, Cloud KMS envelope encryption, audit logging, and startup hydration remain governed by CS-SCME (`server/scme/*`), persisting durable metadata in Supabase PostgreSQL `control_plane.scme_*` tables.
4. **School provisioning flexibility preserved:** Existing shared-database tenant isolation (`shared_schema_isolated`) and standalone/dedicated school database provisioning contracts (`dedicated_database`, `dedicated_customer_gcp_project`, including Cloud SQL provisioning capability) remain intact in `server/tenantDatabaseProvisioner.ts`, `server/db/schoolProvisioningRepository.ts`, and `server/csiime/*`.
5. **No live infrastructure provisioned by code:** This repository configures and validates database compatibility; it does not automatically create Supabase projects, Cloud SQL instances, Cloud Run services, Secret Manager secrets, or live schema mutations.

## Provider-neutral database adapter architecture

All application services (Unified Backend, CS-SCME, migration runner, and tenant provisioning orchestrators) access PostgreSQL exclusively through the provider-neutral `DatabasePool` / `PostgresRuntime` (`server/db/postgres.ts`) and `DatabaseProviderAdapter` (`server/db/adapters/`) contracts backed by Node.js `pg`.

| Module | Role |
| --- | --- |
| `server/db/adapters/databaseAdapter.ts` | Provider-neutral `DatabaseProviderAdapter` contract, shared `SharedPostgresAdapterBase` (pool creation, acquisition instrumentation, safe error classification, transaction management, tenant/control-plane RLS context helpers, readiness verification, graceful shutdown), and deterministic `selectDatabaseProviderForDeployment()`. |
| `server/db/adapters/supabasePostgresAdapter.ts` | `SupabasePostgresAdapter`: validates direct (`:5432`), Supavisor session (`:5432`), and Supavisor transaction (`:6543`, shared default) modes; enforces TLS verification + optional Root CA; rejects `/cloudsql/` sockets and Supabase management API tokens (`sbp_*` / `SUPABASE_SERVICE_ROLE_KEY`); validates restricted `curriculum_runtime` identity; rejects migrations over transaction pooling. |
| `server/db/adapters/cloudSqlPostgresAdapter.ts` | `CloudSqlPostgresAdapter`: supports Cloud SQL Unix sockets (`/cloudsql/<project>:<region>:<instance>` via `PGHOST`, `DATABASE_URL ?host=/cloudsql/...`, or `CLOUD_SQL_CONNECTION_NAME`) and verified TLS TCP + optional server CA cert; enforces configurable pool & connection budgets (`CLOUD_SQL_MAX_INSTANCES`, `CLOUD_SQL_INSTANCE_MAX_CONNECTIONS`); supports controlled migrations (`MIGRATION_DATABASE_URL`); rejects Supabase hostnames, `supavisor_*` pool modes, and shared-platform assignments. |
| `server/db/adapters/standardPostgresAdapter.ts` | `StandardPostgresAdapter`: local development and approved external standard PostgreSQL deployments; rejects `/cloudsql/` sockets and `supavisor_*` pool modes. |
| `server/db/adapters/index.ts` | Deterministic adapter factory (`createDatabaseProviderAdapter`) and conflict-checking resolver (`resolveActiveDatabaseProvider`). |

### Deterministic provider selection matrix

`selectDatabaseProviderForDeployment()` and `resolveActiveDatabaseProvider()` enforce deterministic selection from deployment architecture:

| Deployment Type (`DATABASE_DEPLOYMENT_TYPE`) | Selected Provider | Isolation Model | Default Pool Mode | Notes |
| --- | --- | --- | --- | --- |
| `shared_platform` | `supabase_postgres` | `shared_schema_isolated` | `supavisor_transaction` | Rejects `cloud_sql_postgres` and `/cloudsql/` sockets fail-closed. |
| `shared_school_tenant` | `supabase_postgres` | `shared_schema_isolated` | `supavisor_transaction` | Never creates a separate database or Cloud SQL instance. |
| `standalone_school` | Architecture-selected (`supabase_postgres` or `cloud_sql_postgres`) | `separate_database`, `separate_supabase_project`, or `standalone_cloud_sql` | Provider-appropriate | Follows explicit approved architecture. |
| `dedicated_school_database` | Architecture-selected (`supabase_postgres` or `cloud_sql_postgres`) | `separate_database`, `separate_supabase_project`, or `standalone_cloud_sql` | Provider-appropriate | Carried through `TenantProvisioningContract` & resource evidence. |
| `customer_owned_gcp_project` | `cloud_sql_postgres` | `standalone_cloud_sql` | `direct` | Requires valid `customerProjectId`; rejects `supabase_postgres`. |
| `local_development` | `standard_postgres` | `standard_external` | `direct` | Non-production local development. |

Provider selection **never** picks Cloud SQL merely because `GCP_PROJECT_ID` / `GOOGLE_CLOUD_PROJECT` is present, and **never** overrides an explicit Cloud SQL configuration merely because a Supabase metadata env var is set. Missing or conflicting configurations fail closed (`configuration_missing` / `configuration_malformed`).

### CS-SCME and Unified Backend runtime relationship

- Both **Unified Backend** (`unified-backend`) and **CS-SCME** (`curriculum-scme`) consume the same provider-neutral `PostgresRuntime` / `DatabasePool` abstraction, so CS-SCME startup hydration, durable metadata persistence, and the transactional outbox operate identically across Supabase PostgreSQL and Google Cloud SQL without provider-specific queries.
- Both services maintain separate GCP runtime service accounts (`backend-runtime` vs `scme-runtime`), use the restricted `curriculum_runtime` PostgreSQL credential (`curriculum-postgres-runtime-url`), store zero plaintext secret material in PostgreSQL, and never have access to `MIGRATION_DATABASE_URL`.

## Database provider, TLS, and pooling settings

PostgreSQL 17 or later is required for production (live central Supabase PostgreSQL runs PostgreSQL 17; all migrations `001`–`086` and Cloud Build validation target `postgres:17-alpine`). The `pgcrypto` extension is required for HMAC-verified database authorization contexts (`production.verified_authorization_context_kind()`, `production.current_invitation_token_hash()`).

### Provider & pool mode configuration

| Variable | Allowed Values | Default / Purpose |
| --- | --- | --- |
| `DATABASE_PROVIDER` | `supabase_postgres`, `standard_postgres`, `cloud_sql_postgres` | Defaults to `supabase_postgres` in production (or when targeting `*.supabase.co` / `*.pooler.supabase.com`), `standard_postgres` locally, or `cloud_sql_postgres` when using `/cloudsql/` sockets. Rejects cross-provider conflicts fail-closed. |
| `DATABASE_DEPLOYMENT_TYPE` | `shared_platform`, `shared_school_tenant`, `standalone_school`, `dedicated_school_database`, `customer_owned_gcp_project`, `local_development` | Optional explicit deployment architecture selector enforcing governing provider policy. |
| `DATABASE_POOL_MODE` | `supavisor_transaction`, `supavisor_session`, `direct` | Production shared Cloud Run services default to `supavisor_transaction` (`:6543`). Cloud SQL and standard PostgreSQL require `direct`. |
| `CLOUD_SQL_CONNECTION_NAME` | `<project>:<region>:<instance>` | Standalone Cloud SQL only (requires `DATABASE_PROVIDER=cloud_sql_postgres`). Rejected on Supabase and shared deployments. |
| `CLOUD_SQL_MAX_INSTANCES` / `CLOUD_SQL_INSTANCE_MAX_CONNECTIONS` / `CLOUD_SQL_RESERVED_CONNECTIONS` | Positive integers | Optional standalone Cloud SQL connection budget guard (`maxInstances * PG_POOL_MAX <= maxConnections - reserved`). |
| `DATABASE_URL` | PostgreSQL URI (`postgresql://...`) | Restricted non-owner application runtime credentials (`curriculum_runtime`). Injected via Secret Manager (`curriculum-postgres-runtime-url`). Supports Cloud SQL Unix socket URLs (`postgresql://user:pass@/db?host=/cloudsql/<project>:<region>:<instance>`). |
| `MIGRATION_DATABASE_URL` | PostgreSQL URI (`postgresql://...`) | Separate privileged migration/owner role used **exclusively** by controlled migration jobs (`npm run db:migrate`, `scripts/run-migrations.sh`). **Must** use Direct or Supavisor Session pooling (`:5432`) on Supabase or direct TCP / Unix socket on Cloud SQL, and **must not** match `DATABASE_URL`. |
| `PGSSLMODE` | `verify-full`, `verify-ca`, `require`, `disable` | Defaults to `verify-full`. Production TCP connections strictly reject `disable` (both Supabase and Cloud SQL TCP). |
| `PGSSLROOTCERT` / `DATABASE_SSL_CA_CERT` | File path or PEM string | Optional Root CA / Cloud SQL server CA certificate bundle for `verify-full` certificate validation (`rejectUnauthorized: true`). |
| `PG_POOL_MAX` | `1`–`100` | Bounded per-replica pool size (`4` for `unified-backend`, `3` for `curriculum-scme`, `10` default local). |
| `PG_CONNECTION_TIMEOUT_MS` | `1000`–`60000` | Defaults to `5000` ms. |
| `PG_IDLE_TIMEOUT_MS` | `1000`–`300000` | Defaults to `30000` ms. |
| `PG_STATEMENT_TIMEOUT_MS` | `1000`–`300000` | Defaults to `15000` ms (runtime) and `120000` ms (migrations). |
| `CSTAME_DB_MAX_CONNECTIONS` / `CSTAME_DB_RESERVED_HEADROOM` | Positive integers | Provider-neutral connection budget for CS-TAME (legacy `CSTAME_CLOUD_SQL_*` aliases remain supported). **Operators must confirm exact limits against the selected Supabase plan and Supavisor pooler tier before production launch.** |

### Supavisor transaction pooling compatibility (`:6543`)

Curriculum Server runtime queries are safe for Supavisor transaction pooling (`:6543`):
- Tenant and control-plane RLS scopes use transaction-local `set_config('app.tenant_id', $1, true)` and `set_config('app.authorization_context', $2, true)` strictly inside explicit `BEGIN ... COMMIT/ROLLBACK` transactions (`server/db/tenantContext.ts`).
- Application queries do **not** use named prepared statements, session-level `SET`, `LISTEN`/`NOTIFY`, or temporary tables across requests.
- Migrations (`server/db/migrations.ts`) acquire a session-level `pg_advisory_lock` and therefore **cannot** run over Supavisor transaction pooling (`:6543`). Both `server/db/postgres.ts` (`readMigrationPostgresConfig`), `SupabasePostgresAdapter.validateMigrationEnvironment`, `server/db/migrate.ts`, `scripts/run-migrations.sh`, `server/cfipre/migrationOrchestrationService.ts`, and `deploy/provision-postgresql-databases.sh` fail closed if a migration URL targets port `6543`, `?pool_mode=transaction`, or `?pgbouncer=true`.

### Strict frontend & secret boundary

- `DATABASE_URL`, `MIGRATION_DATABASE_URL`, `SUPABASE_ACCESS_TOKEN`, and `SUPABASE_SERVICE_ROLE_KEY` must **never** appear in browser/PWA code (`src/`), client bundles, logs, error messages, or health endpoints. The adapter layer actively rejects Supabase management/service-role tokens if mistakenly supplied as database credentials.
- Supabase PostgREST (`anon` / `authenticated` Data API) should be disabled or restricted in the Supabase project configuration so all application access flows exclusively through the authenticated Curriculum Server backend (`unified-backend` and internal `curriculum-scme`).

### Troubleshooting common provider configuration errors

- **`configuration_malformed` on Cloud Run shared service**: Verify `DATABASE_PROVIDER=supabase_postgres`, `DATABASE_POOL_MODE=supavisor_transaction`, `PGSSLMODE=verify-full`, port `6543` on `*.pooler.supabase.com`, and that `CLOUD_SQL_CONNECTION_NAME` is unset.
- **`configuration_malformed` on migrations**: Ensure `MIGRATION_DATABASE_URL` is set separately from `DATABASE_URL` and targets port `5432` (direct or Supavisor session pooling on Supabase, or direct TCP / `/cloudsql/` socket on Cloud SQL).
- **`DATABASE_PROVIDER_MISMATCH` during tenant provisioning**: A shared school (`shared_schema_isolated`) cannot be assigned `cloud_sql_postgres` or provisioned with a `/cloudsql/` socket; a `dedicated_customer_gcp_project` school cannot be assigned `supabase_postgres` or a Supabase hostname.

## Controlled migrations (001–081)

Migrations live in `src/db/migrations/` and are executed transactionally in ascending numeric order via `server/db/migrate.ts` (`server/db/migrations.ts`), recording SHA-256 checksums and execution state in `control_plane.schema_migrations`.

### Critical Supabase compatibility migrations (`079`, `080`, and `081`)

On Supabase PostgreSQL, `pgcrypto` is pre-installed in the `extensions` schema rather than `public`. Historical migration `010_verified_database_authorization_context.sql` referenced `public.hmac(...)` with `SET search_path = pg_catalog, public, production, control_plane`, which would cause HMAC RLS checks to fail closed on Supabase.

Forward-only migration **`079_supabase_postgres_pgcrypto_and_rls_compatibility.sql`** resolves this cleanly without mutating applied historical migrations:
- Recreates all `SECURITY DEFINER` authorization-context and RLS helper functions (`010`, `054`, `064`) with `SET search_path = pg_catalog, public, extensions, production, control_plane` and unqualified `hmac(...)`, resolving `pgcrypto` portably in both Supabase (`extensions`) and standard PostgreSQL (`public`).
- Adds `production.pgcrypto_hmac_available()` so `/readyz` (`server/db/readiness.ts`) explicitly verifies `pgcrypto` installation and live `hmac()` execution.
- Preserves exact function signatures, least-privilege `REVOKE ALL / GRANT EXECUTE` boundaries, and Forced RLS policies.

Forward-only migration **`080_cs_scme_durable_transactional_outbox.sql`** eliminates in-process CS-SCME telemetry volatility:
- Adds `control_plane.scme_persistence_outbox` and `control_plane.scme_dependency_access_dedup` with Forced RLS, `FOR UPDATE SKIP LOCKED` partial indexes, lease-based crash recovery, and delivered-only retention indexing.
- 100% compatible with Supabase PostgreSQL and Supavisor Transaction Pooling (`:6543`) with zero session-level advisory locks or session state. See `docs/security/CS_SCME_DURABLE_OUTBOX_ARCHITECTURE.md` for architecture, failure classifications, metrics, and operator runbook.

Forward-only migration **`081_supabase_internal_schema_and_rls_lockdown.sql`** completes database-level isolation for Supabase PostgreSQL independently of PostgREST settings:
- Hardens `control_plane.scme_persistence_outbox` RLS policy to require HMAC-verified `production.current_tenant_id()` rather than unverified `current_setting('app.current_tenant_id', true)`.
- Enables and forces RLS (`ENABLE + FORCE ROW LEVEL SECURITY`) on `control_plane.authorization_context_keys` (zero permissive policies — deny-all to runtime) and on all 27 previously unprotected tables from migrations `069` (`billing.*`), `075`/`078` (`control_plane.scme_*`), and `076`/`077` (`control_plane.central_audit_*`), gating access exclusively to HMAC-verified `production.is_verified_control_plane_context()`.
- Explicitly revokes all schema, table, sequence, function, and default privileges across all 9 internal schemas (`attendance`, `billing`, `central_curriculum`, `central_textbooks`, `cloud_billing`, `control_plane`, `curriculum_flow`, `production`, `school_finance`) from `PUBLIC` and (on Supabase) from `anon` and `authenticated`.

### Running migrations safely

Run only from an operator-approved controlled migration job using `MIGRATION_DATABASE_URL` (Direct or Supavisor Session mode on port `5432`) — never from Cloud Run container startup:

```sh
# 1. Inspect pending migrations (zero mutations)
MIGRATION_DATABASE_URL="postgresql://<migrator>:<password>@<supabase-session-or-direct-host>:5432/postgres?sslmode=verify-full" \
  npm run db:migrate:status

# 2. Dry-run verification
MIGRATION_DATABASE_URL="..." npm run db:migrate -- up --dry-run

# 3. Apply migrations 001–081 and sync authorization_context HMAC key
NODE_ENV=production \
MIGRATION_DATABASE_URL="..." \
CONTROL_PLANE_SECRET="<32+ char secret from Secret Manager>" \
  bash scripts/run-migrations.sh
```

Or use the idempotent provisioning script:

```sh
./deploy/provision-postgresql-databases.sh --mode=supabase-postgres --dry-run
./deploy/provision-postgresql-databases.sh --mode=supabase-postgres --apply --yes
```

## Database identities, RLS, and readiness verification

Use strictly separated PostgreSQL identities:
1. **Migration / schema owner role (`MIGRATION_DATABASE_URL`):** Owns schemas/tables and runs `001`–`081`. Used only by controlled migration jobs (`curriculum-ci-deployer` only; never accessible to Cloud Run runtime services).
2. **Restricted runtime role (`curriculum_runtime` via `DATABASE_URL`):** `LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`. Owns zero application tables, has explicit schema `USAGE` (including `extensions` on Supabase) + table DML + sequence grants, and has `control_plane.authorization_context_keys` explicitly revoked.
3. **Never use `postgres` or `supabase_admin` or `service_role` for ordinary runtime queries.**

`inspectPlatformReadiness()` (`server/db/readiness.ts`) and `/readyz` verify all required dimensions independently:
- Configuration present (`provider`, `poolMode`)
- Database connectivity (`SELECT 1`)
- Migrations current and checksum-valid (`001`–`081`, including `060`, `079`, `080`, and `081`)
- Required extensions available (`pgcrypto` installed + `production.pgcrypto_hmac_available()`)
- Runtime role & permissions verified (non-superuser, non-`BYPASSRLS`, non-owner, no table privileges on `control_plane.authorization_context_keys`)
- Forced RLS & HMAC-signed tenant context verified
- CS-SCME startup hydration & durable outbox recovery status (`scmeHydrated`, `outboxSchemaVerified`)

## Cloud Run deployment configuration

- `deploy/cloud-run/unified-backend-service.yaml` and `deploy/cloud-run/curriculum-scme-service.yaml` no longer attach `run.googleapis.com/cloudsql-instances` by default.
- Both services connect to Supabase PostgreSQL over TLS (`PGSSLMODE=verify-full`, `DATABASE_PROVIDER=supabase_postgres`, `DATABASE_POOL_MODE=supavisor_transaction`) using the Secret Manager secret `curriculum-postgres-runtime-url`.
- Existing GCP runtime service accounts (`backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com`, `scme-runtime@curious-subject-477114-e4.iam.gserviceaccount.com`), Artifact Registry paths, Cloud KMS keys, and Secret Manager containers are preserved unchanged.
- Note on network egress: Cloud Run services require outbound TCP connectivity to the Supabase PostgreSQL / Supavisor host (`:6543` for runtime, `:5432` for migration jobs). If IP allowlisting (Supabase Network Restrictions) is enabled, Cloud Run egress must route through a static Cloud NAT IP allowlisted in Supabase.

## Local development and tests

For disposable local PostgreSQL 17 verification:

```sh
docker run --name curriculum-postgres-dev \
  -e POSTGRES_DB=curriculum_platform \
  -e POSTGRES_USER=curriculum_migrator \
  -e POSTGRES_PASSWORD='<local-only-secret>' \
  -p 5432:5432 postgres:17
```

Run unit and static verification suites:

```sh
npm run test:migrations:static
npm run test:db
npm run test:scme
```

For full disposable PostgreSQL acceptance testing (`POSTGRES_ACCEPTANCE=1`, `DATABASE_TEST_DISPOSABLE=1`, `MIGRATION_DATABASE_URL`, `TEST_DATABASE_URL`), run `npm run test:postgres:acceptance`.

## Backups, PITR, plan capacity, and disaster recovery

This repository does **not** automatically configure or assume Supabase plan quotas, backups, or Point-in-Time Recovery (PITR). Before Prompt 7 / production provisioning, operators **must explicitly confirm and record** from the target Supabase organization and project billing settings:
- **Selected Supabase plan tier & compute add-on** (e.g., Pro / Team / Enterprise + exact Compute size: Micro / Small / Medium / Large / XL).
- **Database disk size, IOPS/throughput limits, and auto-scaling policy**.
- **Exact direct connection limit (`max_connections`) and Supavisor Transaction Pooler max client / default pool size limits** — required to reconcile `CSTAME_DB_MAX_CONNECTIONS`, `CSTAME_DB_RESERVED_HEADROOM`, and Cloud Run `maxScale * PG_POOL_MAX` (`unified-backend` + `curriculum-scme`).
- **Daily backup retention duration** and whether the **Point-in-Time Recovery (PITR) add-on** is purchased and enabled (with exact WAL retention window matching RPO/RTO targets).
- **Restore drill evidence** into a disposable staging Supabase project running PostgreSQL 17 verifying migrations `001`–`086`, Forced RLS, HMAC authorization context, `anon`/`authenticated` zero-privilege isolation, and CS-SCME hydration. Logical dumps and restores (`pg_dump` / `pg_restore`) **must** use PostgreSQL 17+ client binaries to prevent version-mismatch dump failures.
- **Network restrictions & TLS enforcement** (`Enforce SSL on incoming connections`) enabled in the Supabase Dashboard, plus Cloud NAT static egress IP allowlisting if IP restrictions are turned on.
- **PostgREST Data API exposure** restricted/disabled in Supabase Dashboard (defense-in-depth alongside Migration `081` database-level `REVOKE ALL` and Forced RLS across all 9 internal schemas).
