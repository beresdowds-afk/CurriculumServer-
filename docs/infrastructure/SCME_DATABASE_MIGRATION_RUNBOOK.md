# CS-SCME Database Migration & Reconciliation Runbook

- **Source Database (Read-Only):** Central Curriculum Server PostgreSQL 17 (Supabase)
- **Target Database:** Dedicated SCME Cloud SQL PostgreSQL 17 (`curious-subject-477114-e4:europe-west1:curriculum-scme-postgres` / `curriculum_scme`)
- **Authoritative Execution Plane:** Google Cloud Build (`deploy/cloud-build/migrate-scme-database.cloudbuild.yaml`, trigger `curriculum-scme-database-migration`)
- **Implementation Status:** `Built and unit-tested in repository` (Live target migration `NOT EXECUTED`)

---

## 1. Verified SCME Database Dependency Inventory

All database objects touching SCME were audited against central migrations `075`, `078`, `079`, `080`, `081`, and `092`:

| Classification | Objects | Action |
|---|---|---|
| **`SCME_OWNED` (14 Allowlisted Data Tables)** | 1. `control_plane.scme_credential_owners`<br>2. `control_plane.scme_rotation_policies`<br>3. `control_plane.scme_integrations`<br>4. `control_plane.scme_credentials`<br>5. `control_plane.scme_credential_versions`<br>6. `control_plane.scme_access_policies`<br>7. `control_plane.scme_lifecycle_operations`<br>8. `control_plane.scme_approvals`<br>9. `control_plane.scme_credential_dependencies`<br>10. `control_plane.scme_security_alerts`<br>11. `control_plane.scme_access_events` *(immutable audit)*<br>12. `control_plane.scme_encrypted_envelopes` *(ciphertext-only, never decrypted)*<br>13. `control_plane.scme_persistence_outbox`<br>14. `control_plane.scme_dependency_access_dedup` | **MIGRATE_ALLOWLISTED_DATA** in strict FK topological order |
| **`SCME_OWNED` (Local Schema/Trigger/Ledger)** | `control_plane.reject_scme_audit_mutation()`, trigger `scme_access_events_immutable`, `control_plane.scme_schema_migrations` | **PROVISION_LOCALLY_IN_SCME_DB** via `src/db/scme-migrations/001..003` |
| **`SHARED_PLATFORM_DEPENDENCY`** | `pgcrypto`, `control_plane.authorization_context_keys`, `production.is_verified_control_plane_context()` (+ 4 helpers) | **PROVISION_LOCALLY_IN_SCME_DB**; HMAC key bootstrapped from `CONTROL_PLANE_SECRET` (never bulk-copied from central Supabase) |
| **`SHARED_PLATFORM_DEPENDENCY` (Service Contract)** | `production.permissions` (`scme.*` rows) & `production.role_permissions` | **RETAIN_IN_CENTRAL_SUPABASE_SERVICE_CONTRACT**; standalone SCME verifies human admin privileges via signed `X-SCME-Principal-Context` over backend-to-SCME OIDC |
| **`CENTRAL_CURRICULUM_SERVER_OWNED`** | `control_plane.cmag_provider_configs`, `control_plane.central_audit_*`, `control_plane.schema_migrations`, all `production.*`, `curriculum_flow.*`, `central_curriculum.*`, `central_textbooks.*`, `school_finance.*`, `attendance.*`, `billing.*`, `cloud_billing.*` | **STRICTLY_EXCLUDED_NON_SCME** (fail-closed rejection in `validateMigrationObjectAllowlist`) |
| **`OTHER_APPLICATION_OWNED`** | RentMyCar / Rentmaikar & other EastForte organisational products | **STRICTLY_EXCLUDED_NON_SCME** |

---

## 2. Standalone SCME Schema Migration Chain & Ledger

Central migrations `src/db/migrations/001..096` are **never modified**. SCME maintains its own independent chain under `src/db/scme-migrations/`:

1. `001_scme_foundation_and_auth_context.sql` — `pgcrypto`, `control_plane` + `production` schemas, dedicated ledger `control_plane.scme_schema_migrations`, `control_plane.authorization_context_keys`, and 5 portable PG17 HMAC context functions.
2. `002_scme_core_tables_and_rls.sql` — 12 core `SCME_OWNED` tables, indexes, `scme_access_events_immutable` trigger, ciphertext-prefix `CHECK` constraint, and `ENABLE` + `FORCE ROW LEVEL SECURITY`.
3. `003_scme_outbox_and_role_hardening.sql` — `scme_persistence_outbox`, `scme_dependency_access_dedup` (with Migration 092 hardened context-kind RLS), and least-privilege `scme_runtime_user` grants & assertions.

CLI commands:
- Static validation: `npx tsx scripts/scme/run-scme-migrations.ts --verify-static`
- Status inspection: `npx tsx scripts/scme/run-scme-migrations.ts --status`
- Idempotent apply: `npx tsx scripts/scme/run-scme-migrations.ts --apply` (requires `SCME_MIGRATION_DATABASE_URL`; rejects Supabase, `curriculum_platform`, `postgres`, and runtime DB users)

---

## 3. Controlled 17-Stage Data Migration & Maintenance-Window Cutover Procedure

1. **Pre-Flight Rehearsal (Cloud Build Dry Run):** Run trigger `curriculum-scme-database-migration` with `_DRY_RUN=true`. Verifies static chain, applies `001..003` twice on ephemeral PG17, and runs full migration engine unit tests.
2. **Provision Dedicated Target (`Pipeline B`):** Obtain PIAM + human approval (`requester != approver != executor`) and run `curriculum-scme-cloud-sql-provision` (`_DRY_RUN=false`) to provision `curriculum-scme-postgres` / `curriculum_scme` (private IP only).
3. **Apply Standalone SCME Schema (`Pipeline C`):** Run `curriculum-scme-database-migration` with `_EXECUTE_SCHEMA_MIGRATION=true` (and `_EXECUTE_DATA_MIGRATION=false`) to populate `control_plane.scme_schema_migrations` (`[1, 2, 3]`) and bootstrap `authorization_context_keys`.
4. **Dry-Run Source Baseline Capture:** Run `migrate-scme-data.ts --dry-run` against read-only central Supabase source + dedicated `curriculum_scme` target to record source counts, SHA-256 baseline hashes, and zero-plaintext validation.
5. **Approved Maintenance Window & Write Freeze:** Announce SCME maintenance window, pause SCME credential mutations (`writeFreezeConfirmed=true`), and record the current `curriculum-scme` Cloud Run revision digest and pre-cutover secret version reference.
6. **Controlled Allowlisted Data Copy (`Pipeline D`):** Run `migrate-scme-data.ts --execute --write-freeze-confirmed`. Copies ONLY the 14 allowlisted tables in FK order using `ON CONFLICT (...) DO NOTHING` (safe to replay or resume via `--resume-from-table`). Ciphertext envelopes are copied untouched without decryption.
7. **Deterministic Reconciliation Gate:** Cutover is **BLOCKED** unless EVERY table reports:
   - `sourceRowCount === targetRowCountAfter`
   - `sourceContentSha256 === targetContentSha256`
   - `foreignKeyIntegrityVerified === true`
   - `ciphertextVerified === true`
   - zero plaintext secret leaks
8. **Cloud Run Cutover (`Pipeline E`):** Bind `curriculum-scme-postgres-runtime-url` to the dedicated `scme_runtime_user` connection string, deploy `curriculum-scme` by immutable `@sha256:` digest with `--add-cloudsql-instances=curious-subject-477114-e4:europe-west1:curriculum-scme-postgres`, verify `/livez`, `/readyz` (all 6 component flags `true`), and backend-to-SCME OIDC calls.

---

## 4. Rollback Procedure & Source Data Preservation

- **Central Supabase source tables (`control_plane.scme_*`) are NEVER deleted or truncated during migration or cutover.**
- If post-cutover verification fails:
  1. Immediately freeze SCME write traffic.
  2. Export any post-cutover delta written to `curriculum-scme-postgres` to evaluate write divergence before rolling back.
  3. Roll `curriculum-scme` back to the recorded pre-cutover immutable Cloud Run revision and prior `curriculum-scme-postgres-runtime-url` secret version.
  4. Re-verify `/readyz` and backend-to-SCME OIDC traffic.
- Decommissioning legacy `control_plane.scme_*` tables in central Supabase requires a **separate future approval** after an extended production stability soak period.
