# Curriculum Server — Database Production Readiness & Provisioning Remediation Report

**Repository:** `beresdowds-afk/CurriculumServer-` (branch: `main`)  
**Engine Standard:** PostgreSQL 17  
**Migration Baseline:** `001`–`094` (`2026.12.24-m094`)  
**Final Production Decision:** **`BLOCKED_PENDING_EXTERNAL_CONFIGURATION`** (NEVER `PRODUCTION_READY` without live external GCP/Supabase/PIAM/DR/GitHub evidence)

---

## 1. Evidence Classification Discipline

| Classification | Meaning |
| --- | --- |
| **Implemented in code** | Control exists in repository source code, SQL migrations, or Cloud Build YAML. |
| **Tested in repository** | Verified via deterministic unit, TLS PKI, static, CLI negative, and mocked integration tests in workspace. |
| **Configured in infrastructure** | Live GCP/Supabase/GitHub resource configuration inspected and confirmed (requires external cloud access). |
| **Operationally verified** | Live PostgreSQL 17 replay, live TLS handshake, live PIAM consumption, and isolated DR restore drill executed with audit artifacts. |
| **Production certified** | Zero `FAIL`, zero `BLOCKED`, and zero `NOT_VERIFIED` across all applicable readiness checks in `evaluateDatabaseProductionReadiness()`. |

---

## 2. Remediation Coverage (DB-01 through DB-12)

- **DB-01 (Strict TLS Verification):** Eliminated all 3 `rejectUnauthorized: false` paths in `deploy/provision-postgresql-databases.sh` and `deploy/deploy-central-curriculum-textbook-databases.sh`; added `scripts/db/strictPostgresTls.ts`; verified with real OpenSSL + Node `tls` PKI tests (valid CA, untrusted cert, expired cert, wrong hostname, missing CA, `sslmode=disable` block).
- **DB-02 (Complete Dynamic Migration Verification):** Created `server/db/canonicalMigrationVerifier.ts` deriving expected migrations dynamically from `src/db/migrations/` (001–094, no hardcoded 088 ceiling) and wired into `server/tenantDatabaseProvisioner.ts`.
- **DB-03 (Approval-Bound Database Provider & Expiry):** Created forward-only Migration `094_approval_bound_database_provider_hardening.sql` (preserving byte-for-byte immutability of `001`–`093`) and updated `TenantDatabaseProvisioningService` + `PostgresProvisioningRepository` to authoritatively enforce provider, isolation model, PG17 version, resource allocation, and approval expiration.
- **DB-04 (Cloud SQL Allocation Safety):** Created `server/db/databaseAllocationAndCloudSqlGovernance.ts`, removed unsafe implicit `curriculum_platform` / `curriculum-postgres-prod` defaults from `deploy/provision-postgresql-databases.sh` and `deploy/cloud-build/provision-postgresql-databases.cloudbuild.yaml`, and hard-blocked Central Curriculum Server and Rentmaikar from EastForte Cloud SQL.
- **DB-05 (Cloud SQL Instance Reconciliation):** Centralized canonical Cloud SQL config with explicit `UNRESOLVED_PENDING_LIVE_GCP_INSPECTION` tracking for `curriculum-postgres-prod` vs `curriculum-postgres-primary`, 13-attribute inspection, 5-state classification, and `autoRecreatePermitted: false` / `autoDeletePermitted: false`.
- **DB-06 (Identity, Isolation, Forced RLS & SCME Acceptance):** Expanded `DATABASE_CHECKS` in `server/tenantDatabaseProvisioner.ts` to 20 mandatory checks covering runtime identity, non-owner/`NOSUPERUSER`/`NOBYPASSRLS`, tenant/instance/resource binding, Forced RLS, cross-tenant/cross-instance/cross-DB boundaries, and SCME secret isolation (blocking central platform & reserved SCME secrets).
- **DB-07 (Connection Pooling & Multi-Workload Capacity Governance):** Created `server/db/databaseCapacityGovernance.ts` enforcing aggregate `max_connections` budgets, reserved admin/migration slots, runtime-vs-migration credential separation, bounded timeouts, bounded retries, and pool telemetry.
- **DB-08 (Backup & Disaster Recovery Acceptance Framework):** Created `server/dr/databaseRecoveryAcceptance.ts` enforcing 10 mandatory DR criteria including hard-blocking any restore targeting production, configurable RTO/RPO targets, PG17 verification, and documented operational runbook.
- **DB-09 (Cloud Build Exclusive Provisioning Governance):** Confirmed zero GitHub Actions workflows remain; updated `provision-postgresql-databases.cloudbuild.yaml` and `privileged-execution-triggers.yaml` with explicit `_DEPLOYMENT_CATEGORY` and fail-closed `UNSET` Cloud SQL defaults; marked live GitHub `main` branch protection `NOT_VERIFIED`.
- **DB-10 (Idempotent State Machine & Partial-Failure Recovery):** Added completed-stage preservation and durable resource reuse in `TenantDatabaseProvisioningService` & `PostgresProvisioningRepository`, approval expiration re-check on retry, and concurrent execution lock tests.
- **DB-11 (Unified Database Production Readiness Engine):** Created `server/db/databaseProductionReadinessEngine.ts` + CLI `scripts/db/evaluate-database-production-readiness.ts` covering all 4 deployment categories and all 6 mandatory readiness domains with strict `NOT_VERIFIED` honesty and deep credential redaction.
- **DB-12 (Comprehensive Testing & Verification):** Upgraded `server/tenantDatabaseProvisioner.test.ts` and created `server/db/databaseProductionReadinessRemediation.test.ts`.
