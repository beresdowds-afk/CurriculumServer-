# PostgreSQL 17 Migration & Forced RLS Acceptance Pipeline

**Canonical Registry Version:** `2026.12.20-m090` (`packages/shared-types/src/canonicalMigrationRegistry.ts`)  
**Migration Sequence:** `src/db/migrations/001_initial_control_plane.sql` through `090_textbook_generator_production_readiness.sql` (`90` contiguous immutable SQL files)  
**Static Verification Status:** `PASS_REPOSITORY_VERIFIED`  
**Live PostgreSQL 17 Replay Status:** **`BLOCKED_TOOLING`** *(Docker and `psql` are unavailable in the AI Studio workspace container; live replay MUST execute on a Docker-enabled Cloud Build worker via `deploy/cloud-build/validation.cloudbuild.yaml`.)*

---

## 1. Database Architecture & Connection Separation
- **Central Curriculum Server Database:** Supabase PostgreSQL 17 (`DATABASE_PROVIDER=supabase_postgres`).
  - **Runtime Path (`DATABASE_URL`):** Supavisor Transaction Pooler (`DATABASE_POOL_MODE=supavisor_transaction`), `PGSSLMODE=verify-full`, `PG_POOL_MAX=4`, non-owner, non-superuser, `NOBYPASSRLS` role. No unsafe silent fallback to direct owner connections.
  - **Migration Path (`MIGRATION_DATABASE_URL`):** Separate direct migration owner role used strictly during approved migration windows; never mounted on runtime frontend or application request pools.
- **Standalone School Databases:** Dedicated customer-owned Cloud SQL / approved standalone school databases; central SCME vault migrations (`075`, `078`, `080`) are structurally excluded (`standaloneSchoolSafe: false`) from standalone school migration closures by `CANONICAL_MIGRATION_REGISTRY`, while migration `090` is owned by `central_textbooks` (`databaseTarget: control_plane_central_db`).
- **Historical Immutability:** Migrations `001–090` (including checksum-sensitive `081`) are NEVER modified or renumbered.

---

## 2. Reproducible PostgreSQL 17 Acceptance Pipeline (`scripts/postgres-acceptance.ts`)

When executed inside `deploy/cloud-build/validation.cloudbuild.yaml` (or an authorized operator machine with Docker running PostgreSQL 17):
1. Starts an isolated, disposable `postgres:17` container with separate `migration_owner` and non-owner `app_runtime` roles (`NOSUPERUSER NOBYPASSRLS`).
2. Executes `npm run db:migrate` applying `001` through `090` in strict numeric order with advisory locking.
3. Executes `npm run db:migrate:status` validating ordering, contiguity, and SHA-256 checksums.
4. Verifies `server_version_num >= 170000`, `rolsuper = false`, `rolbypassrls = false`, `owns = 0`, and `production.pgcrypto_hmac_available() = true`.
5. Executes all 9 live PostgreSQL integration suites (`postgres.integration.test.ts`, `authorization.integration.test.ts`, `securityRoutes.integration.test.ts`, `schoolAdministration.integration.test.ts`, `logisticsRepository.integration.test.ts`, `hostelAllocation.integration.test.ts`, `migrations061to064.integration.test.ts`, `supabaseStage7Acceptance.integration.test.ts`, `scmeDurableOutbox.postgres.integration.test.ts`) with `POSTGRES_ACCEPTANCE_REQUIRED=1` and asserts `0` failed and `0` skipped tests.

```bash
# Authoritative Cloud Build PG17 acceptance invocation (disposable DB only — NEVER run against production):
POSTGRES_ACCEPTANCE=1 \
DATABASE_TEST_DISPOSABLE=1 \
CONTROL_PLANE_SECRET="<SYNTHETIC_32_PLUS_CHAR_TEST_SECRET>" \
MIGRATION_DATABASE_URL="postgresql://migration_owner:<PASS>@localhost:5432/curriculum_test" \
TEST_DATABASE_URL="postgresql://app_runtime:<PASS>@localhost:5432/curriculum_test" \
TEST_DATABASE_SSLMODE=disable \
npm run test:postgres:acceptance
```
