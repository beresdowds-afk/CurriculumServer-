# PostgreSQL 17 Infrastructure Alignment & Operations Runbook

**Project:** Curriculum Server (`beresdowds-afk/CurriculumServer-`, branch: `main`)  
**GCP Project:** `curious-subject-477114-e4` (`europe-west1`)  
**Authoritative Validation & Provisioning Control Plane:** Google Cloud Build (`deploy/cloud-build/validation.cloudbuild.yaml`, `deploy/cloud-build/provision-postgresql-databases.cloudbuild.yaml`)  
**GitHub Actions Status:** Retired (`.github/workflows/` contains 0 active workflow files)  
**Target Database Engine:** PostgreSQL 17 (`postgres:17-alpine` in Cloud Build, `POSTGRES_17` for optional Cloud SQL, Supabase PostgreSQL 17 for Central Curriculum Server)

---

## 1. Verified Live Infrastructure Baseline (Stage 0)

1. **Central Platform Database:** Runs on **Supabase PostgreSQL 17** (`DATABASE_PROVIDER=supabase_postgres`, Supavisor transaction pooler `:6543` for runtime, direct/session `:5432` for controlled migrations, TLS `verify-full`).
2. **Standalone SCME Database:** Runs on dedicated Cloud SQL PostgreSQL 17 (`curriculum_scme`, `DATABASE_PROVIDER=cloud_sql_postgres`, `DATABASE_POOL_MODE=direct`).
3. **Immutable Migration History (`001`–`086`) + Additive Migration `087`:**
   - All 86 original migrations (`001`–`086`) remain completely untouched to preserve SHA-256 checksum parity with `control_plane.schema_migrations`.
   - Additive forward migration `087_tenant_database_resources_postgresql17_engine.sql` preserves historical `'PostgreSQL 16'` records while aligning active tenant database engine checks to `'PostgreSQL 17'`.

---

## 2. Repository & Cloud Build Changes Implemented (Stages 1–2)

| Layer | Key Files | Alignment Implemented |
| --- | --- | --- |
| **Cloud Build Validation** | `deploy/cloud-build/validation.cloudbuild.yaml` | Ephemeral `postgres:17-alpine` validation service, sequential migration & RLS verification. |
| **Cloud Build Privileged Provisioning** | `deploy/cloud-build/provision-postgresql-databases.cloudbuild.yaml`, `deploy/cloud-build/privileged-execution-triggers.yaml` | Canonical Cloud Build provisioning pipeline gated by CS-IIME, independent PIAM, and native human approval on `^main$`. |
| **Canonical Provisioning Script** | `deploy/provision-postgresql-databases.sh` | Enforces `server_version_num >= 170000`, defaults to `--mode=supabase-postgres --dry-run`, provisions `POSTGRES_17` in optional `--mode=gcp-cloudsql`. |
| **Retired Overlapping Provisioning** | `deploy/deploy-central-curriculum-textbook-databases.sh` | Mutating `--apply` and `--seed-nerdc-baseline` retired (fail-closed); read-only domain verification retained under `BLOCKED_UNTIL_OVERLAP_RESOLVED`. |
| **Tenant Provisioner & Migrations** | `server/tenantDatabaseProvisioner.ts`, `src/db/migrations/087_tenant_database_resources_postgresql17_engine.sql` | Active tenant provisioning aligned to PostgreSQL 17 while preserving historical PostgreSQL 16 records. |
| **Shell Script Governance** | `scripts/governance/reviewed-script-baseline.json`, `scripts/governance/shell-script-governance.sh` | SHA-256 baseline verified across all 18 governed shell scripts (`0` drifted). |

> **Rollback Preservation:** No historical migration files (`001`–`086`) were modified or rewritten, and no destructive schema operations were introduced.

---

## 3. Live PostgreSQL 17 Verification Checklist (Operator-Executed)

### 3.1 Cloud Build Validation Run
```bash
gcloud builds triggers run curriculum-manual-validation \
  --project=curious-subject-477114-e4 \
  --region=europe-west1 \
  --branch="main"
```
Confirm:
- Ephemeral `postgres:17-alpine` applies all sequential migrations cleanly and verifies `server_version_num >= 170000`, `production.pgcrypto_hmac_available() = true`, and Forced RLS.

### 3.2 Live Central Supabase PostgreSQL 17 SQL Checks (Read-Only)
Using `MIGRATION_DATABASE_URL` (`:5432`, `sslmode=verify-full`):
```sql
SELECT version(), current_setting('server_version_num')::int AS server_version_num;
SELECT production.pgcrypto_hmac_available() AS hmac_ok;
SELECT count(*) AS applied_migrations, max(version) AS highest_version
FROM control_plane.schema_migrations
WHERE status = 'applied';
```

---

## 4. Backup, PITR, and Disaster Recovery Requirements (PostgreSQL 17)

1. **Automated Daily Backups:** Enabled with minimum 14-day retention on production PostgreSQL 17 instances.
2. **Point-in-Time Recovery (PITR):** Continuous WAL archiving enabled for granular recovery.
3. **Client Tooling Parity:** Backup/restore tooling (`pg_dump`, `pg_restore`, `psql`) must match PostgreSQL 17+.
4. **Restore Drills:** Perform periodic restore drills against isolated non-production environments to validate recovery integrity.

---

## 5. Rollback Procedure & Stage 5 Cleanup Gate

- **Rollback:** Revert the Cloud Run revision or Cloud Build deployment commit without altering applied immutable migrations; forward-fix any schema issue via a new additive migration.
- **Cleanup Gate:** Retain retired overlapping scripts in read-only/blocked governance status until formally signed off by CS-IIME and platform operators.
