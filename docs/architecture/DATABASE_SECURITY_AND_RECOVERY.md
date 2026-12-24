# Database Security, Isolation, Capacity & Disaster Recovery Architecture

> **Governing Provider Architecture:**
> - **Central Curriculum Server:** **Supabase PostgreSQL 17** (`central_curriculum_server`, `shared_schema_isolated`, Supavisor transaction pooler `:6543` for runtime, direct/session `:5432` for controlled migrations). NEVER allocated onto EastForte Cloud SQL.
> - **Curriculum Flow Standalone Schools:** Dedicated **Supabase PostgreSQL 17** (`separate_database` / `separate_supabase_project`) OR explicitly approved **EastForte GCP Cloud SQL PostgreSQL 17** (`standalone_cloud_sql`).
> - **Customer-Owned Standalone Schools:** Dedicated **Customer-Owned GCP Cloud SQL PostgreSQL 17** (`dedicated_customer_gcp_project`) in the school's own GCP project (never EastForte project `curious-subject-477114-e4`).
> - **EastForte Organisational Projects:** Explicitly approved **EastForte Cloud SQL PostgreSQL 17** (`eastforte_organisational_project`), strictly isolated from Central Curriculum Server and Rentmaikar.
> - **Rentmaikar Boundary:** Untouched and strictly forbidden from EastForte Curriculum Cloud SQL provisioning.

---

## 1. Strict TLS Transport Security (DB-01)
- All TypeScript database adapters (`server/db/adapters/*`), migration tooling (`scripts/db/strictPostgresTls.ts`), and shell provisioning runners (`deploy/provision-postgresql-databases.sh`, `deploy/deploy-central-curriculum-textbook-databases.sh`) enforce **fail-closed TLS certificate verification** (`rejectUnauthorized: true`, hostname verification, explicit CA certificate loading via `DATABASE_SSL_CA_CERT` or `PGSSLROOTCERT`).
- `rejectUnauthorized: false` is **unconditionally prohibited** across the entire codebase and enforced by automated negative tests.
- `sslmode=disable` is **rejected in production** for remote hosts and permitted ONLY for Unix sockets, local Cloud SQL Auth Proxy loopback (`CLOUD_SQL_AUTH_PROXY_ACTIVE=1`), or local disposable non-production test containers (`NODE_ENV=test` + `DATABASE_TEST_DISPOSABLE=1`).

---

## 2. Runtime Identities, Least Privilege & SCME Secret Boundaries (DB-06)
- **Application Runtime Role (`curriculum_runtime` / tenant runtime roles):** Enforced non-owner, `NOSUPERUSER`, `NOBYPASSRLS`, DML-only (`SELECT`, `INSERT`, `UPDATE`, `DELETE`), zero access to `control_plane.authorization_context_keys`, zero access to central platform or SCME vault secrets.
- **Migration Role:** Separate privileged credential (`MIGRATION_DATABASE_URL`) used solely inside Cloud Build controlled migration pipelines; strictly isolated from runtime connection pools (`server/db/databaseCapacityGovernance.ts`).
- **SCME Authoritative Secret Plane:** SCME remains the authoritative central secrets-management engine. Tenant provisioning strictly blocks referencing reserved SCME databases (`curriculum_scme`), SCME roles (`scme_*`), or central platform Secret Manager secrets (`curriculum-postgres-migration-url`, `curriculum-control-plane-secret`, `curriculum-scme-*`).

---

## 3. Multi-Tenant Isolation & Row-Level Security (RLS)
- Tenant isolation is enforced at both the application boundary (verified HMAC-signed authorization contexts + parameterized `tenant_id` scoping) and the PostgreSQL 17 engine layer (`ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY`).
- All runtime database access executes inside transaction-local signed contexts (`set_config(..., true)`) to prevent cross-tenant leakage across recycled pooled connections.
- Tenant provisioning requires all 20 mandatory `DATABASE_CHECKS` (connectivity, PG17, runtime identity, non-owner, `NOSUPERUSER`, `NOBYPASSRLS`, no privileged credential access, tenant/instance/resource binding, schema ownership, RLS policies & enforcement, cross-tenant/cross-instance/cross-DB rejection, protected tables guarded, SCME secret access & tenant binding) before transitioning any tenant database to `ready`.

---

## 4. Connection Pooling & Multi-Workload Capacity Governance (DB-07)
- Governed by `server/db/databaseCapacityGovernance.ts`:
  - Explicit per-service and per-school pool ceilings (`instanceCount * maxConnectionsPerInstance`).
  - Reserved superuser/admin connections (`>= 10` default) and dedicated migration connections (`>= 10` default) excluded from runtime pool budgets.
  - Hard ceiling preventing aggregate demand from exceeding PostgreSQL `max_connections` (with safe runtime headroom <= 85%).
  - Mandatory `idleTimeoutMs`, `connectionTimeoutMs`, `statementTimeoutMs`, bounded retry attempts (`<= 3`), and pool exhaustion telemetry.

---

## 5. Backup, PITR & Disaster Recovery Operational Runbook (DB-08)

### 5.1 Formal 10-Point Recovery Acceptance Criteria
Evaluated programmatically by `server/dr/databaseRecoveryAcceptance.ts`:
1. Automated daily backups configured (`DR-01`)
2. Recent backup completed within configurable max age (default `<= 24h`) with artifact reference (`DR-02`)
3. Retention policy meets minimum production requirement (`>= 30 days`) (`DR-03`)
4. Point-in-Time Recovery (PITR) / WAL archiving enabled (`>= 7 days` window) (`DR-04`)
5. Restoration runbook documented and versioned (`DR-05`)
6. **Isolated restoration drill executed into a strictly non-production target** — any attempt targeting production is **HARD-BLOCKED** (`DR-06`)
7. Restored engine verified as **PostgreSQL 17** (`DR-07`)
8. Post-restore migration ledger (`001–094`), Forced RLS, auth context, and data checksums verified (`DR-08`)
9. Measured RTO `<= targetRtoMinutes` (default `60 min`) (`DR-09`)
10. Measured RPO `<= targetRpoMinutes` (default `15 min`) (`DR-10`)

### 5.2 Emergency Restoration & Incident Procedures
1. **Isolated Backup Restore Verification (Standard Drill):**
   - Provision an isolated non-production recovery instance/project (PostgreSQL 17). NEVER restore into a live production database or instance.
   - Restore latest daily snapshot or PITR timestamp into the isolated target.
   - Run `bash deploy/provision-postgresql-databases.sh --mode=direct-postgres --verify-only` against the isolated target and execute `verifyCompleteMigrationEvidence()` across `001–094`.
   - Record measured RTO, measured RPO, artifact ID, and evidence hash into `evaluateDatabaseRecoveryAcceptance()`.
2. **Logical Data Corruption / Accidental Deletion (PITR Procedure):**
   - Freeze mutating traffic on affected workload or tenant.
   - Determine exact last-known-good UTC timestamp prior to corruption.
   - Restore to an **isolated PostgreSQL 17 recovery instance** at that PITR timestamp.
   - Validate affected tenant rows, RLS invariants, and referential integrity on the isolated instance before executing controlled, audited forward reconciliation.
3. **Regional Outage / Cloud Provider Failure:**
   - Verify health of primary region (`eu-west-1` for Supabase Central; `europe-west1` for Cloud SQL standalone/org instances).
   - For Cloud SQL REGIONAL HA instances, confirm automatic standby failover and verify TLS + Forced RLS + read/write health.
   - For full-region unavailability, execute cross-region backup restore into an isolated PostgreSQL 17 instance in the designated secondary region under dual-control PIAM + human approval, update SCME secret references cleanly, and verify full readiness report (`scripts/db/evaluate-database-production-readiness.ts`) prior to traffic cutover.
