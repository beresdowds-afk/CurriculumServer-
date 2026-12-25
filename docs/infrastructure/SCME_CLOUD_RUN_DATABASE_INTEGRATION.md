# CS-SCME Cloud Run (`curriculum-scme`) Dedicated Cloud SQL Integration

- **Cloud Run Service:** `curriculum-scme` (`europe-west1`, `curious-subject-477114-e4`)
- **Service Account:** `scme-runtime@curious-subject-477114-e4.iam.gserviceaccount.com`
- **Dedicated Cloud SQL Instance:** `curious-subject-477114-e4:europe-west1:curriculum-scme-postgres` (`curriculum_scme`)
- **Implementation Status:** `Implemented and built in repository` (Live Cloud Run deployment `NOT EXECUTED`)

---

## 1. Cloud Run Service Manifest & Runtime Boundary (`deploy/cloud-run/curriculum-scme-service.yaml`)

| Setting | Canonical Value | Enforcement |
|---|---|---|
| Ingress | `run.googleapis.com/ingress: internal` | Enforced in manifest, `deploy-curriculum-scme.cloudbuild.yaml`, and live IAM checks |
| Authentication | `--no-allow-unauthenticated` (OIDC caller `backend-runtime` only) | Zero `allUsers` or `allAuthenticatedUsers` |
| Dedicated Cloud SQL Attachment | `run.googleapis.com/cloudsql-instances: curious-subject-477114-e4:europe-west1:curriculum-scme-postgres` | Verified in Cloud Build Step 2.3 and `--add-cloudsql-instances` deploy flag |
| Database Provider | `DATABASE_PROVIDER=cloud_sql_postgres`, `SCME_DATABASE_NAME=curriculum_scme`, `SCME_CLOUD_SQL_NETWORK_MODE=private_ip_only` | Rejects `supabase_postgres`, `supavisor_transaction`, `curriculum-postgres-prod`, `curriculum-postgres-primary`, and `curriculum-postgres-runtime-url` |
| Migration Ledger | `SCME_MIGRATION_LEDGER_TABLE=control_plane.scme_schema_migrations` | Verified by `PostgresScmeRepository.verifyConnectionAndSchema()` |
| Container Sizing & Scaling | `1 vCPU`, `1024 MiB`, `containerConcurrency: 40`, `minScale: 1`, `maxScale: 6`, `timeoutSeconds: 120`, `PORT=8080` | Preserves bounded `maxScale * PG_POOL_MAX = 18` runtime DB connections |
| Secrets (Secret Manager) | `DATABASE_URL` (`curriculum-scme-postgres-runtime-url`), `STORAGE_VAULT_KEYS` (`curriculum-scme-storage-vault-keys`), `STORAGE_VAULT_ACTIVE_KEY_ID` (`curriculum-scme-storage-vault-active-key-id`), `CONTROL_PLANE_SECRET` (`curriculum-control-plane-secret`) | Never mounts `MIGRATION_DATABASE_URL`, `curriculum-postgres-runtime-url`, or `AUDIT_SIGNING_KMS_KEY_VERSION` |

---

## 2. Fail-Closed Runtime Database Validation (`server/scme/scmeDatabaseRuntime.ts`)

At startup, `resolveScmeDatabaseRuntimeConfig()` enforces:
1. `DATABASE_PROVIDER` must equal `cloud_sql_postgres` (rejecting Supabase/Supavisor URLs and hosts).
2. `CLOUD_SQL_CONNECTION_NAME` must equal `curious-subject-477114-e4:europe-west1:curriculum-scme-postgres` (rejecting `curriculum-postgres-prod`, `curriculum-postgres-primary`, `curriculum-flow-*`, `school-*`, `tenant-*`, and RentMyCar/Rentmaikar).
3. Transport must be either Cloud SQL Auth Proxy Unix socket (`/cloudsql/curious-subject-477114-e4:europe-west1:curriculum-scme-postgres`) or private RFC1918/internal TCP with `PGSSLMODE=verify-full` and CA cert (public TCP hosts rejected fail-closed).
4. Database name must be `curriculum_scme` (never `curriculum_platform` or `postgres`).
5. Runtime DB role must never be `scme_migrator`, `postgres`, `supabase_admin`, or any superuser/migrator role.
6. Connection pool budget (`PG_POOL_MAX <= 3`, total budgeted `<= 85%` of `max_connections`) must stay within bounds.

---

## 3. Strengthened Component Health Model (`apps/scme/server.ts`)

SCME distinguishes process liveness from dependency readiness without ever exposing secrets, hostnames, connection strings, or KMS key identifiers:

- **`GET /livez` & `GET /api/v1/scme/health` (Liveness):** Returns HTTP 200 `{ status: 'alive', components: { applicationLiveness: true, ... } }` whenever the Node.js HTTP process is responsive (used by Cloud Run `livenessProbe`).
- **`GET /readyz` (Readiness / Startup Probe):** Evaluates and reports 6 boolean component readiness flags (HTTP 200 only when all 6 are `true`, otherwise HTTP 503):
  1. `applicationLiveness` — HTTP server initialized and not shutting down.
  2. `databaseConnectivity` — Live `SELECT 1` succeeds against `curriculum_scme`.
  3. `databaseSchemaReadiness` — All 14 `control_plane.scme_*` tables + HMAC context helpers present.
  4. `migrationCompleteness` — Dedicated `control_plane.scme_schema_migrations` contains `[1, 2, 3]` with zero failed/incomplete rows.
  5. `cryptographicServiceReadiness` — Cloud KMS master key / storage vault envelope wrapping configured.
  6. `secretManagementReadiness` — SCME engine & durable persistence outbox initialized.

---

## 4. Container Packaging & Graceful Shutdown (`apps/scme/Dockerfile`)

- Multi-stage `node:22-bookworm-slim` build producing exclusively `dist/scme/server.cjs` (verified free of `dist/server.cjs`, `dist/server-app`, `dist/flow-app`).
- Includes `src/db/scme-migrations/` (read-only migration checksum reference for runtime verification) and executes as non-root user `node`.
- Handles `SIGTERM` / `SIGINT` by marking readiness `false`, stopping outbox timers, draining active HTTP requests, and cleanly closing the `pg.Pool`.
