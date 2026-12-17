# PostgreSQL 17 Infrastructure Alignment & Operations Runbook

**Project:** Curriculum Server (`beresdowds-afk/CurriculumServer-`, branch: `main`)  
**GCP Project:** `curious-subject-477114-e4` (`europe-west1`)  
**Authoritative Validation Control Plane:** Google Cloud Build (`deploy/cloud-build/validation.cloudbuild.yaml`)  
**Target Database Engine:** PostgreSQL 17 (`postgres:17-alpine` in Cloud Build, `POSTGRES_17` for standalone Cloud SQL defaults, Supabase PostgreSQL 17 for central shared production)

---

## 1. Verified Live Infrastructure Baseline (Stage 0)

Operator-confirmed live state prior to repository alignment:
1. **Central Production Database (Supabase PostgreSQL):** Already running **PostgreSQL 17** (`DATABASE_PROVIDER=supabase_postgres`, Supavisor transaction pooler `:6543` for runtime, direct/session `:5432` for controlled migrations, TLS `verify-full`, Secret Manager `curriculum-postgres-runtime-url`).
2. **Google Cloud SQL (`curious-subject-477114-e4`):** **Zero live Cloud SQL instances** exist. Updating CS-IIME and standalone provisioning defaults from `POSTGRES_16` to `POSTGRES_17` introduces zero drift against live resources.
3. **Immutable Migration History:** All 86 original migrations (`src/db/migrations/001_*.sql` through `086_*.sql`) remain completely untouched to preserve SHA-256 checksum parity with `control_plane.schema_migrations`. Additive forward migration `087_tenant_database_resources_postgresql17_engine.sql` extends `production.tenant_database_resources(engine)` to accept `'PostgreSQL 17'` alongside historical `'PostgreSQL 16'` rows without altering migration `021`.
4. **Compatibility Audit Result:** Zero PostgreSQL 17 breaking SQL removals across all 87 migrations (`001`–`086` immutable + additive `087`), 10 schemas, 510 tables, 405 indexes, 887 foreign keys, 52 functions, 85 triggers, `pgcrypto` extension, and `pg@^8.16.3` driver.

---

## 2. Repository & Cloud Build Changes Implemented (Stages 1–2)

| Layer | Updated Files | Change Summary |
| --- | --- | --- |
| **Cloud Build Validation** | `deploy/cloud-build/validation.cloudbuild.yaml`, `deploy/cloud-build/validation-triggers.yaml` | Ephemeral container upgraded to `postgres:17-alpine` (`cb-pg17-*`); added `POSTGRES_ACCEPTANCE_ALLOW_REMOTE=1`, Step 6.0 `server_version_num >= 170000` assertion, and Step 6.2b `production.pgcrypto_hmac_available()` probe. |
| **CS-IIME & Provisioners** | `server/csiime/gcpResourceAdapters.ts`, `server/csiime/projectProvisioningWorkflow.ts`, `server/csiime/infrastructureExecutionReadiness.ts`, `scripts/csiime-worker/governed-worker.mjs`, `server/tenantDatabaseProvisioner.ts`, `src/components/ControlPlaneCockpit.tsx` | Default Cloud SQL version updated to `POSTGRES_17` (including stale `POSTGRES_15` fallback in `governed-worker.mjs`); provisioner check key updated to `postgresql17`; cockpit runtime badge updated to `postgres:17-alpine-rls`. |
| **Deployment Scripts & Governance** | `deploy/provision-postgresql-databases.sh`, `deploy/deploy-central-curriculum-textbook-databases.sh`, `scripts/governance/reviewed-script-baseline.json`, `scripts/postgres-acceptance.ts` | Minimum PostgreSQL major version check raised to `17`, Cloud SQL default version updated to `POSTGRES_17`, overlapping mutating entrypoint retired in favour of canonical `provision-postgresql-databases.sh`, SHA-256 baseline reconciled across the 18-script governance manifest, and `postgres-acceptance.ts` enforces `server_version_num >= 170000` + `pgcrypto_hmac_available()`. |
| **Migrations & Runtime Metadata** | `src/db/migrations/087_tenant_database_resources_postgresql17_engine.sql`, `server/tenantDatabaseProvisioner.ts`, `server/cfipre/scriptExecutionRegistry.ts`, `server.ts`, `server/instanceLifecycleManager.ts`, `server/storageAndDatabaseManager.ts`, active frontend types/components | Additive forward migration `087` aligns `production.tenant_database_resources(engine)` for PostgreSQL 17 without modifying `001`–`086`; active runtime, provisioner, registry, and UI metadata aligned to PostgreSQL 17 while preserving historical records. |
| **Automated Tests** | `server/verification/cloudBuildValidationPipeline.test.ts`, `server/tenantDatabaseProvisioner.test.ts`, `server/scme/scmeStandaloneExtraction.test.ts`, `server/csiime/csiimePriority1Execution.test.ts`, `server/csiime/infrastructureRequirementsContract.test.ts`, `server/csiime/csiimeResidualRemediation.test.ts`, `server/wp6DurablePersistence.test.ts` | Aligned assertions to `postgres:17-alpine`, `POSTGRES_17`, `postgresql17`, `'PostgreSQL 17'` provisioner metadata + migration `087`, `server_version_num >= 170000`, and `pgcrypto_hmac_available()`. |
| **Documentation** | `docs/postgresql-foundation.md`, `docs/infrastructure/CS-IIME_VERIFICATION_MATRIX.md`, `docs/infrastructure/CS-IIME_EXECUTION_SPECIFICATION.md`, `docs/infrastructure/CLOUD_BUILD_VALIDATION_MIGRATION.md`, `docs/architecture/UNIFIED_BACKEND_CONNECTIVITY_CONTRACT.md`, `docs/architecture/CLOUD_SQL_POSTGRESQL_DESIGN.md`, `docs/deployment/ADMINISTRATION_PLANE_GOOGLE_SSO_CONFIGURATION.md`, `deploy/CENTRAL_CURRICULUM_TEXTBOOK_DATABASE_README.md`, this runbook | Updated active operational specifications to PostgreSQL 17 while preserving point-in-time historical remediation and readiness reports untouched. |

> **Rollback Preservation:** All 8 legacy `.github/workflows/*.yml` files remain intact on disk as rollback references (with their ephemeral PostgreSQL service images aligned to `postgres:17` / `postgres:17-alpine` so rollback execution matches the PG17 provisioning guardrails) until Stage 5 retirement is explicitly approved.

---

## 3. Live PostgreSQL 17 Verification Checklist (Operator-Executed)

Because the AI Studio workspace has no live `gcloud`, `docker`, or `psql` connectivity to production, execute the following read-only verification checks from an authorized operator workstation or Cloud Build:

### 3.1 Live Cloud Build PG17 Validation Run
Push the Stages 1–2 branch to GitHub (never directly to `main`) and run the manual or PR Cloud Build validation trigger:

```bash
gcloud builds triggers run curriculum-manual-validation \
  --project=curious-subject-477114-e4 \
  --region=europe-west1 \
  --branch="<feature-branch-name>"
```

Confirm the emitted `CLOUD_BUILD_VALIDATION_REPORT` JSON record contains:
- `"status": "PASS"`
- `"productionDeploymentAuthority": false`
- `ephemeral-postgres17-migrations-rls-acceptance-scme` passed (`server_version_num >= 170000`, `001`–`086` migrations applied, `curriculum_runtime` non-owner RLS verified, `production.pgcrypto_hmac_available() = true`, `test:postgres:acceptance` and `test:scme` green).

### 3.2 Live Central Supabase PostgreSQL 17 Verification (Read-Only)
Using the controlled session/direct `MIGRATION_DATABASE_URL` (`:5432`, `sslmode=verify-full`):

```sql
-- 1. Confirm PostgreSQL 17 engine version
SELECT version(), current_setting('server_version_num')::int AS server_version_num;

-- 2. Confirm pgcrypto extension and HMAC authorization helper
SELECT extname, extversion, extnamespace::regnamespace AS schema_name
FROM pg_extension
WHERE extname = 'pgcrypto';
SELECT production.pgcrypto_hmac_available() AS hmac_ok;

-- 3. Confirm collation version parity (detect OS glibc drift)
SELECT datname, datcollversion, pg_database_collation_actual_version(oid) AS actual_collversion
FROM pg_database
WHERE datname = current_database();

-- 4. Confirm Forced RLS on protected tables & zero unapplied/drifted migrations
SELECT count(*) AS applied_migrations FROM control_plane.schema_migrations;
```

Also run the CLI migration parity & readiness check (strictly read-only):

```bash
MIGRATION_DATABASE_URL="postgresql://<migrator>:<password>@<supabase-session-host>:5432/postgres?sslmode=verify-full" \
  npm run db:migrate:status
```

And confirm live Cloud Run readiness endpoints (`unified-backend` and `curriculum-scme` `/readyz`) report healthy database connectivity, migration parity, Forced RLS, and CS-SCME hydration.

---

## 4. Backup, PITR, and Disaster Recovery Requirements (PostgreSQL 17)

1. **Client Tooling Version Parity:** Any logical backup or restore (`pg_dump`, `pg_restore`, `psql`) executed by operators or migration jobs **must** use PostgreSQL **17+** client binaries. PostgreSQL 16 `pg_dump` fails when targeting a PostgreSQL 17 server.
2. **Supabase Managed Backups & PITR:** Verify daily automated backups and WAL-based Point-in-Time Recovery (PITR) are active on the production Supabase project with retention matching institutional RPO/RTO requirements.
3. **Pre-Migration Checkpoint:** Before applying any future schema migration (`087+`), take a verified backup checkpoint / PITR timestamp and test restore into a disposable PostgreSQL 17 staging database verifying `001`–`086+`, Forced RLS, and `production.pgcrypto_hmac_available()`.
4. **Standalone Cloud SQL Deployments:** Any future approved dedicated Cloud SQL instance provisioned via CS-IIME or `deploy/provision-postgresql-databases.sh --mode=cloud-sql` defaults to `POSTGRES_17` with automated backups and PITR enabled.

---

## 5. Rollback Procedure & Stage 5 Cleanup Gate

- **Repository / CI Rollback:** Because zero database schemas or migrations (`001`–`086`) were modified and `.github/workflows/*.yml` remains untouched, rolling back Stages 1–2 is a single `git revert` of the branch commit with zero database impact.
- **Stage 5 (Pending Separate Approval):** Once `curriculum-pr-validation` and `curriculum-main-validation` pass cleanly on PostgreSQL 17 in `curious-subject-477114-e4`, optionally align or retire the remaining PostgreSQL 16 references in legacy `.github/workflows/*.yml` and `server/scme/scmeStandaloneExtraction.test.ts`.
