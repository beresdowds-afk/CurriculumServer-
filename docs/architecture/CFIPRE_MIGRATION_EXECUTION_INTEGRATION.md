# CFIPRE Database Migration Execution Integration

## 1. Single Authoritative Migration Engine
- `server/db/migrations.ts` and `server/db/migrate.ts` remain the **only** SQL migration framework in the repository.
- `server/cfipre/migrationOrchestrationService.ts` wraps `discoverMigrations`, `inspectMigrations`, and `applyMigrations` for planning, dry-run inspection, contract-target validation, Forced-RLS verification, and safe reconciliation.

## 2. Remediated Environment Variable Precedence & Script Semantics
1. **Unified Target Resolution (`resolveMigrationDatabaseTarget`)**:
   - `MIGRATION_DATABASE_URL` strictly takes precedence over `DATABASE_URL` across TypeScript (`server/db/migrate.ts`, `migrationOrchestrationService.ts`) AND Bash (`scripts/run-migrations.sh`, `scripts/provision-tenant-db.sh`).
   - Safe non-secret target identifiers (`postgres://<host>:<port>/<db>`) are recorded in contracts and logs — raw credentials are never emitted.
   - Execution rejects any mismatch against the approved provisioning contract's `migrationTargetIdentifier` (`MIGRATION_TARGET_MISMATCH`, HTTP 403).
2. **`scripts/provision-tenant-db.sh` Semantic Remediation**:
   - Explicitly documents and enforces its real responsibility: **Shared-Database Tenant Schema Readiness & Forced-RLS Boundary Verification** across `production`, `school_finance`, and `billing` (does not misrepresent global migrations as creating a separate physical database).
   - Supports `--dry-run` (zero SQL writes) and `MIGRATION_DATABASE_URL` > `DATABASE_URL`.

## 3. Migration History Immutability
- Existing migrations `001_initial_control_plane.sql` through `056_central_iam_school_ownership_authority.sql` are untouched.
- Additive migration `057_cfipre_unified_intelligence_and_orchestration.sql` adds CFIPRE tables without duplicating `control_plane.schema_migrations`.
- Checksum mismatches on applied migrations fail closed (`MIGRATION_CHECKSUM_MISMATCH`, HTTP 409) and never rewrite history.
