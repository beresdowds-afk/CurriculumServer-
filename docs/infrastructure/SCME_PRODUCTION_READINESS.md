# CS-SCME Dedicated Cloud SQL Production Readiness Assessment

- **Assessment Scope:** Dedicated SCME Cloud SQL PostgreSQL 17 Infrastructure, Standalone Schema & Data Migration, Cloud Run Integration, and Google Cloud Build Automation
- **GCP Project / Region:** `curious-subject-477114-e4` (`797788066041`) / `europe-west1`
- **Final Production Readiness Decision:** **`BLOCKED_PENDING_PRODUCTION_APPROVAL`**

> **Strict Honesty Statement:** All repository-level engineering, standalone SQL migrations, controlled data-migration engine, Cloud Run runtime guards, health checks, Cloud Build pipelines, documentation, and automated unit/static tests have been implemented and verified inside this workspace. **NO live GCP resources, Cloud SQL instances, Cloud KMS keys, Secret Manager secrets, Cloud Run services, or live PostgreSQL 17 instances were provisioned, modified, or executed from this environment.**

---

## 1. Maturity Status Matrix

| Workstream Component | Status | Evidence Basis |
|---|---|---|
| Dedicated SCME Cloud SQL architecture & isolation governance (`databaseAllocationAndCloudSqlGovernance.ts`) | `Built and tested` | Unit & isolation tests pass |
| Dedicated SCME runtime config & connection budget (`scmeDatabaseRuntime.ts`) | `Built and tested` | Unit & negative security tests pass |
| Standalone SCME SQL migration chain & ledger (`src/db/scme-migrations/001..003`, `scmeMigrationRunner.ts`, `scripts/scme/run-scme-migrations.ts`) | `Built and tested` | Static PG17 validator & mock PG runner tests pass |
| Controlled 14-table SCME data migration & SHA-256 reconciliation engine (`scmeDataMigrationEngine.ts`, `scripts/scme/migrate-scme-data.ts`) | `Built and tested` | Dual-pool simulation, allowlist, ciphertext & resume tests pass |
| Strengthened `/livez` & `/readyz` 6-component health probes (`apps/scme/server.ts`) | `Built and tested` | Standalone SCME bundle builds & health tests pass |
| Cloud Build Pipelines A–F & Tier B triggers (`provision-scme-cloud-sql.cloudbuild.yaml`, `migrate-scme-database.cloudbuild.yaml`, `deploy-curriculum-scme.cloudbuild.yaml`, `privileged-execution-triggers.yaml`) | `Implemented in repository` | CI/CD authority audit & negative YAML governance tests pass |
| Live GCP VPC private service access & `curriculum-scme-postgres` instance creation | `Configured in GCP: NO` (Not executed) | Requires human cost/capacity + PIAM approval & Cloud Build Pipeline B execution |
| Live PostgreSQL 17 ephemeral + target migration rehearsal | `Operationally verified: NO` | Requires Cloud Build worker with Docker PG17 & private VPC connectivity |
| Live `curriculum-scme` cutover & backend-to-SCME OIDC acceptance test | `Production certified: NO` | Blocked pending Pipelines B → C → D → E → F under approved maintenance window |

---

## 2. Ten-Point Architecture Isolation Verification

| # | Mandatory Isolation Invariant | Repository Enforcement | Status |
|---|---|---|---|
| 1 | Central Curriculum Server (`unified-backend`) retains Supabase PostgreSQL 17 | `databaseAllocationAndCloudSqlGovernance.ts`; central migrations `001..096` untouched | **VERIFIED IN REPO** |
| 2 | SCME uses dedicated Cloud SQL PG17 (`curriculum-scme-postgres` / `curriculum_scme`) | `scmeDatabaseRuntime.ts`, `curriculum-scme-service.yaml`, `provision-scme-cloud-sql.cloudbuild.yaml` | **VERIFIED IN REPO** |
| 3 | Curriculum Flow standalone schools remain on separate Cloud SQL (`curriculum-postgres-prod` / per-school) | `databaseAllocationAndCloudSqlGovernance.ts` mutual isolation guard | **VERIFIED IN REPO** |
| 4 | SCME and Curriculum Flow do NOT share Cloud SQL instances | Rejects `curriculum-postgres-prod` / `curriculum-postgres-primary` for SCME AND rejects `curriculum-scme-postgres` for non-SCME | **VERIFIED IN REPO** |
| 5 | RentMyCar / Rentmaikar remains outside both boundaries | Explicitly rejected in `databaseAllocationAndCloudSqlGovernance.ts` & Pipeline A | **VERIFIED IN REPO** |
| 6 | Other EastForte organisational products remain outside both boundaries | Explicitly excluded in dependency inventory & governance policy | **VERIFIED IN REPO** |
| 7 | SCME remains authoritative secrets-management & cryptographic key-access engine | `curriculum-scme-master-key` preserved exclusively for `scme-runtime`; never reused as Cloud SQL CMEK | **VERIFIED IN REPO** |
| 8 | Backend-to-SCME OIDC remains intact | Internal ingress, `--no-allow-unauthenticated`, `backend-runtime` invoker & signed principal context preserved | **VERIFIED IN REPO** |
| 9 | Cloud Build remains sole authoritative provisioning & deployment plane | Zero GitHub Actions; `npm run verify:cicd-authority` passes 100% | **VERIFIED IN REPO** |
| 10 | No unrelated central database data migrated or deleted | 14-table strict allowlist; `retainSourceDataInSupabase: true`; zero central deletes | **VERIFIED IN REPO** |

---

## 3. External Prerequisites Required Before Lifting `BLOCKED_PENDING_PRODUCTION_APPROVAL`

1. **Human Cost & Architecture Sign-Off:** Approve machine tier (`db-custom-2-7680` or adjusted sizing), SSD capacity, regional HA, and VPC private service access range (`_PRIVATE_NETWORK`) in `curious-subject-477114-e4` (`europe-west1`).
2. **Optional Cloud SQL CMEK Key Setup:** Create dedicated Cloud KMS key `curriculum-scme-cloudsql-cmek` (distinct from `curriculum-scme-master-key`) and grant `roles/cloudkms.cryptoKeyEncrypterDecrypter` to the Cloud SQL Service Agent.
3. **Cloud Build Trigger Registration:** Register `curriculum-scme-cloud-sql-provision` and `curriculum-scme-database-migration` in Google Cloud Build (`europe-west1`, manual main-branch triggers, `approvalRequired: true`, SA `curriculum-ci-deployer`).
4. **PIAM Dual-Control Approval:** Obtain independent PIAM approval (`requester != approver != executor`) for Pipelines B, C, D, and E.
5. **Secret Manager Provisioning:** Populate `curriculum-scme-postgres-migration-url` (`scme_migrator`) and update `curriculum-scme-postgres-runtime-url` (`scme_runtime_user`) pointing to `curriculum-scme-postgres/curriculum_scme`, with `scme-runtime` scoped strictly to runtime secrets.
6. **Live Ephemeral PG17 & Maintenance-Window Cutover Execution:** Execute Pipelines A → B → C → D (with `_WRITE_FREEZE_CONFIRMED=true` and 100% SHA-256 reconciliation) → E → F, then execute an isolated Cloud SQL backup/PITR restoration drill.
