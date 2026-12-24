# PostgreSQL 17 Infrastructure Alignment & Operations Runbook

**Project:** Curriculum Server (`beresdowds-afk/CurriculumServer-`, branch: `main`)  
**GCP Project (EastForte):** `curious-subject-477114-e4` (`europe-west1`)  
**Authoritative Validation & Provisioning Control Plane:** Google Cloud Build (`deploy/cloud-build/validation.cloudbuild.yaml`, `deploy/cloud-build/provision-postgresql-databases.cloudbuild.yaml`)  
**GitHub Actions Status:** Retired (`.github/workflows/` contains `0` active workflow files; enforced by `scripts/governance/verify-cicd-authority.ts`)  
**Target Database Engine:** PostgreSQL 17 (`postgres:17-alpine` in Cloud Build, `POSTGRES_17` for Cloud SQL, Supabase PostgreSQL 17 for Central Curriculum Server)  
**Canonical Migration Chain:** `001`–`094` (`CANONICAL_MIGRATION_REGISTRY_VERSION = '2026.12.24-m094'`)

---

## 1. Deployment Category & Provider Architecture

```
+--------------------------------------------------------------------------------+
|                     CURRICULUM SERVER DATABASE TOPOLOGY                        |
+--------------------------------------------------------------------------------+
|                                                                                |
|  1. Central Curriculum Server (central_curriculum_server)                      |
|     Provider: Supabase PostgreSQL 17 (shared_schema_isolated, Forced RLS)      |
|     Runtime:  Supavisor :6543 (TLS verify-full) | Migrator: Direct :5432       |
|     Rule:     HARD-BLOCKED from EastForte Cloud SQL                            |
|                                                                                |
|  2. Curriculum Flow Standalone School (curriculum_flow_standalone_school)      |
|     Provider: Dedicated Supabase PG17 OR approved EastForte Cloud SQL PG17     |
|     Rule:     Approval-bound provider/isolation/PG17/expiry (Migration 094)    |
|                                                                                |
|  3. Customer-Owned Standalone School (customer_owned_standalone_school)        |
|     Provider: Dedicated Customer GCP Cloud SQL PG17 (customer's own project)   |
|     Rule:     HARD-BLOCKED from EastForte project curious-subject-477114-e4    |
|                                                                                |
|  4. EastForte Organisational Project (eastforte_organisational_project)        |
|     Provider: EastForte Cloud SQL PG17 (curious-subject-477114-e4)             |
|     Rule:     Explicit non-Central, non-Rentmaikar DB & instance required      |
|                                                                                |
|  OUT OF SCOPE / PROTECTED: Rentmaikar (never modified or targeted)             |
|  CENTRAL SECRETS ENGINE:   SCME (dedicated curriculum_scme DB, isolated vault) |
+--------------------------------------------------------------------------------+
```

---

## 2. Migration Immutability & Complete Verification (DB-02 & DB-03)

- **Historical Migrations `001`–`093`:** Strictly byte-for-byte immutable. Never edited or rewritten.
- **Forward-Only Migration `094_approval_bound_database_provider_hardening.sql`:** Persists `approved_database_provider`, `approved_isolation_model`, `approved_postgresql_version`, `approved_resource_allocation`, and `expires_at` on `production.tenant_provisioning_approvals` with backward-compatible backfill and cross-column CHECK constraints.
- **Dynamic Verification (`server/db/canonicalMigrationVerifier.ts`):** Dynamically discovers all migrations from `src/db/migrations/` (no hardcoded 088 ceiling) and enforces all 10 checks (all expected applied, zero pending/failed/partial/duplicate/gaps/unexpected, exact SHA-256 checksums, schema version match) before any database can reach `ready`.

---

## 3. Cloud SQL Governance & Unresolved Naming Discrepancy (DB-04 & DB-05)

- **No Implicit Cloud SQL Defaults:** Both `deploy/provision-postgresql-databases.sh` and `deploy/cloud-build/provision-postgresql-databases.cloudbuild.yaml` default `_CLOUD_SQL_INSTANCE: UNSET` and `_PG_DATABASE: UNSET`. Executing `--mode=gcp-cloudsql` without explicit deployment category, strategy, project, region, instance, database name, owner, and PG 17 fails closed.
- **Unresolved Instance Naming Discrepancy:** Legacy scripts referenced `curriculum-postgres-prod` while planning documents referenced `curriculum-postgres-primary`. `server/db/databaseAllocationAndCloudSqlGovernance.ts` (`CANONICAL_CLOUD_SQL_CONFIG`) preserves this discrepancy transparently as `UNRESOLVED_PENDING_LIVE_GCP_INSPECTION` — **never guessing, auto-recreating, or deleting an existing instance**.
- **13-Point Reconciliation:** Live Cloud SQL instances must be classified via `reconcileCloudSqlInstance()` into one of the 5 governed states (`COMPLIANT_EXISTING_INSTANCE`, `EXISTING_REQUIRES_NON_DESTRUCTIVE_RECONCILIATION`, `EXISTING_REQUIRES_PRIVILEGED_MODIFICATION`, `CONFLICTING_OR_UNSAFE_INSTANCE`, `MISSING_INSTANCE`).

---

## 4. Cloud Build Exclusive Provisioning Governance & Branch Protection (DB-09)

- **Sole Execution Plane:** Google Cloud Build trigger `curriculum-provision-postgresql-databases` (`deploy/cloud-build/privileged-execution-triggers.yaml`) is manual-only, `^main$` branch-only, `approvalConfig.approvalRequired: true`, zero pull-request access, fail-closed `_DRY_RUN: 'true'`, `_CONFIRM_GCP_INFRASTRUCTURE: 'false'`, `_PIAM_APPROVAL_REF: UNSET`.
- **GitHub Main-Branch Protection:** Repository `beresdowds-afk/CurriculumServer-` branch `main` MUST enforce PR reviews, dismissed stale approvals, conversation resolution, linear/signed commit policy, and required Cloud Build status checks. **Live GitHub branch protection status is `NOT_VERIFIED` from this offline workspace** and requires external verification prior to production certification.

---

## 5. Operator Verification & Readiness Commands

```bash
# 1. Static migration chain & governance integrity
npm run test:migrations:static
bash scripts/governance/shell-script-governance.sh check --baseline scripts/governance/reviewed-script-baseline.json
npx tsx scripts/governance/verify-cicd-authority.ts

# 2. Evaluate unified Database Production Readiness Engine (DB-11)
npx tsx scripts/db/evaluate-database-production-readiness.ts --category=central_curriculum_server
npx tsx scripts/db/evaluate-database-production-readiness.ts --category=customer_owned_standalone_school
```
