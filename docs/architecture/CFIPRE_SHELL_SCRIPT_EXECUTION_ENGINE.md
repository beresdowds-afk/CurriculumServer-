# CFIPRE Shell Script Execution Engine (`server/cfipre/scriptExecutionRegistry.ts`)

## 1. Security Controls Enforced
- **Explicit Allowlist Only**: Unregistered scripts fail closed with `SCRIPT_NOT_REGISTERED` (403).
- **Workspace Path Confinement**: `assertSafeWorkspacePath` validates `path.resolve` starts with `baseDir + path.sep` and rejects `..` or null bytes (`SCRIPT_PATH_TRAVERSAL`).
- **Live SHA-256 Verification**: Script contents are hashed on disk before execution; tampering rejects with `SCRIPT_CHECKSUM_MISMATCH` (409).
- **Zero Shell Interpolation**: Subprocesses invoke `execFile('bash', [absPath, ...validatedArgs])` — never `exec` or `shell: true`. Typed argument validation rejects shell metacharacters (`; | & $ < > ( ) \ \r \n \0`) with `SHELL_INJECTION_DETECTED`.
- **Execution Identity & Production PIAM Gate**: Unapproved identities fail with `UNAPPROVED_EXECUTION_IDENTITY` (403). Production apply without verified PIAM approval + contract hash fails with `PRODUCTION_APPLY_UNAUTHORIZED` (403).
- **Secret Redaction**: `redactSensitiveOutput` masks PostgreSQL credentials, Bearer tokens, API keys, PEM keys, and `*_SECRET` env values before persistence or API response.
- **Independent Verification**: Exit code `0` alone is never sufficient; every script has a `verificationContract` that verifies actual target resource state.

## 2. Registered Scripts Matrix
| Script ID | Repository Path | Approved Identities | Typed Arguments | Dry-Run | Prod PIAM | Verification Contract |
|---|---|---|---|---|---|---|
| `run_migrations` | `scripts/run-migrations.sh` | `curriculum-migration-worker`, `curriculum-ci-deployer`, `platform-admin-operator` | `--dry-run` | Yes | No | `verify_migration_history_and_checksums` |
| `provision_tenant_db` | `scripts/provision-tenant-db.sh` | `curriculum-migration-worker`, `curriculum-script-executor`, `platform-admin-operator` | `<tenant_uuid>`, `--dry-run` | Yes | No | `verify_tenant_forced_rls` |
| `provision_central_storage` | `scripts/provision-central-storage.sh` | `curriculum-script-executor`, `curriculum-ci-deployer` | `<tenant_uuid>` | No | **Yes** | `verify_gcs_bucket_isolation` |
| `provision_sirat_auth` | `scripts/provision-sirat-auth.sh` | `curriculum-script-executor`, `curriculum-migration-worker`, `platform-admin-operator` | `--tests-only` | Yes | No | `verify_sirat_rls_and_tests` |
| `provision_cf_hr` | `scripts/provision-cf-hr.sh` | `curriculum-script-executor`, `curriculum-migration-worker`, `platform-admin-operator` | `--tests-only` | Yes | No | `verify_cf_hr_isolation` |
| `verify_cloud_run_jobs` | `scripts/verify-cloud-run-jobs.sh` | `curriculum-script-executor`, `curriculum-ci-deployer`, `platform-admin-operator` | None | Yes | No | `verify_cloud_run_job_exists` |
| `provision_postgresql_databases` | `deploy/provision-postgresql-databases.sh` | `curriculum-ci-deployer`, `curriculum-script-executor` | `--mode=<gcp-cloudsql\|direct-postgres>`, `--dry-run`, `--apply`, `--verify-only` | Yes | **Yes** | `verify_postgres_86_table_rls_invariants` |
| `provision_gcp_foundation` | `deploy/provision-curriculum-gcp-foundation.sh` | `curriculum-ci-deployer` | `--dry-run`, `--apply` | Yes | **Yes** | `verify_gcp_foundation_apis_and_sa` |
