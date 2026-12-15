# Curriculum Server — Shell Script Governance, Classification & Execution Control Report

**Repository:** `beresdowds-afk/CurriculumServer-`  
**GCP Project:** `curious-subject-477114-e4` (`europe-west1`)  
**Governance Manager:** `scripts/governance/shell-script-governance.sh` (`v2.0.0`)  
**Reviewed Baseline Manifest:** `scripts/governance/reviewed-script-baseline.json` (assessment metadata only — **never** an unrestricted execution allow-list)  
**Machine-Readable TSV Registry:** `scripts/governance/shell-script-control-registry.tsv`

---

## 1. Architecture Boundaries & Integration Map

This integration connects `scripts/governance/shell-script-governance.sh` into the existing Curriculum Server architecture without creating a competing provisioning engine, approval store, or execution plane:

| Architectural Component | Authoritative Role | Actual Files Changed / Added | Key Functions / Interfaces |
| --- | --- | --- | --- |
| **Governance Manager** | Repository-level `.sh` discovery, explicit policy classification, SHA-256 content hashing, drift detection, report generation (never executes target scripts) | `scripts/governance/shell-script-governance.sh`, `scripts/governance/reviewed-script-baseline.json`, `scripts/governance/shell-script-control-registry.tsv` | `discover_scripts()`, `policy_for()`, `sha256_file()`, `load_baseline()`, `audit`, `check`, `classify`, `hash` |
| **Shared Governance Types** | Canonical TypeScript contracts for script controls, approval records, eligibility decisions, Cloud Build requests, and Section 12 audit evidence | `packages/shared-types/src/shellScriptGovernance.ts`, `packages/shared-types/src/index.ts` | `ShellScriptControlRecord`, `ShellScriptReviewedApprovalRecord`, `ShellScriptEligibilityDecision`, `CloudBuildScriptExecutionRequest`, `ShellScriptExecutionAuditEvidence` |
| **CS-IIME Governance Authority** | Sole execution eligibility, content-hash verification, approval enforcement, adopt-before-create check, DB provider enforcement, Cloud Build submission builder, and tamper-evident audit logging | `server/csiime/shellScriptGovernanceService.ts`, `server/csiime/routes.ts` | `ShellScriptGovernanceService.inspectInventory()`, `registerReviewedApproval()`, `evaluateExecutionEligibility()`, `submitControlledCloudBuildExecution()`, `/api/v1/csiime/scripts/governance/*` |
| **CFIPRE Readiness Authority** | Preserved as the authoritative provisioning readiness evaluator before feature/tenant/textbook/storage provisioning scripts are requested | `server/cfipre/readinessAndConfigService.ts` (reused), `server/cfipre/scriptExecutionRegistry.ts` (`assertSafeWorkspacePath`, `computeFileSha256`, `redactSensitiveOutput` reused), `server/features/provisioningReadinessEngine.ts` (reused) | `evaluateAuthoritativeFeatureReadiness()`, `evaluateCfipreReadiness()`, `assertSafeWorkspacePath()` |
| **Provisioning Orchestrator** | Maps authorized provisioning workflows (`sirat_auth_provisioning`, `cf_hr_provisioning`, `tenant_db_readiness`, `textbook_db_provisioning`, `textbook_db_migration`, `textbook_db_verification`, `central_storage_provisioning`) to CFIPRE readiness -> CS-IIME eligibility -> Cloud Build controlled execution without self-approving or elevating privileges | `server/features/provisioningOrchestrator.ts`, `server/features/provisioningReadinessRoutes.ts`, `server.ts` | `FeatureProvisioningOrchestrator.requestGovernedScriptExecution()`, `POST /api/v1/provisioning-readiness/scripts/request` |
| **Google Cloud Build Control Plane** | Exclusive automation & controlled single-script execution plane (PR/source-change gate, scheduled audit, and single-script controlled execution — never batch, never GitHub Actions execution plane) | `cloudbuild.yaml`, `deploy/cloud-build/shell-script-governance-audit.cloudbuild.yaml`, `deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml`, `deploy/cloud-build/shell-script-governance-triggers.yaml` | `verify-shell-script-governance` step, PR audit trigger, scheduled audit trigger, single-script controlled execution pipeline |

---

## 2. Complete Repository Shell Script Classification Report (18 Scripts)

All 18 `.sh` files discovered in the repository were inspected directly in source code:

| # | Script Path | SHA-256 (prefix) | Category | Risk | Execution Policy | Approval | Execution Identity | DB Provider Rule | Adopt-Before-Create | Remediation | Conflict |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `scripts/governance/shell-script-governance.sh` | `f86e2da2675d` | `GOVERNANCE_UTILITY` | **LOW** | `CLOUD_BUILD_READ_ONLY_AUDIT` | `NO` | `cloudbuild-governance-sa` | `NONE` | `READ_ONLY` | `COMPLIANT` | `NONE` |
| 2 | `scripts/verify-cloud-run-jobs.sh` | `8d376c856ba5` | `READ_ONLY_VERIFICATION` | **LOW** | `CLOUD_BUILD_READ_ONLY_AUDIT` | `NO` | `cloudbuild-verification-sa` | `NONE` | `READ_ONLY` | `COMPLIANT` | `NONE` |
| 3 | `scripts/verify-csiime-governed-readiness.sh` | `b914526eebf2` | `READ_ONLY_VERIFICATION` | **LOW** | `CLOUD_BUILD_READ_ONLY_AUDIT` | `NO` | `cloudbuild-verification-sa` | `NONE` | `READ_ONLY` | `COMPLIANT` | `NONE` |
| 4 | `scripts/verify-gcp-domain-separation.sh` | `eb27ab564bbc` | `READ_ONLY_VERIFICATION` | **LOW** | `CLOUD_BUILD_READ_ONLY_AUDIT` | `NO` | `cloudbuild-verification-sa` | `NONE` | `READ_ONLY` | `COMPLIANT` | `NONE` |
| 5 | `scripts/textbook-db/textbook-db-verify.sh` | `43dee8582c68` | `READ_ONLY_VERIFICATION` | **LOW** | `CLOUD_BUILD_READ_ONLY_AUDIT` | `NO` | `cloudbuild-verification-sa` | `SUPABASE_DEFAULT_CLOUDSQL_DEDICATED_ONLY` | `READ_ONLY` | `REMEDIATION_RECOMMENDED` | `NONE` |
| 6 | `scripts/provision-cf-hr.sh` | `17d6af6b7791` | `FEATURE_PROVISIONING_CF_HR` | **HIGH** | `CONTROLLED_DRY_RUN_OR_APPROVED_APPLY` | `YES_FOR_APPLY_NO_FOR_DRY_RUN` | `curriculum-migration-worker` | `SUPABASE_DEFAULT_CLOUDSQL_DEDICATED_ONLY` | `REQUIRED_EXISTING_GUARDED` | `COMPLIANT_WITH_SAFEGUARDS` | `NONE` |
| 7 | `scripts/provision-sirat-auth.sh` | `c80c2e53ee19` | `FEATURE_PROVISIONING_SIRAT_AUTH` | **HIGH** | `CONTROLLED_DRY_RUN_OR_APPROVED_APPLY` | `YES_FOR_APPLY_NO_FOR_DRY_RUN` | `curriculum-migration-worker` | `SUPABASE_DEFAULT_CLOUDSQL_DEDICATED_ONLY` | `REQUIRED_EXISTING_GUARDED` | `COMPLIANT_WITH_SAFEGUARDS` | `NONE` |
| 8 | `scripts/provision-tenant-db.sh` | `be58a681e8d0` | `TENANT_DATABASE_PROVISIONING` | **HIGH** | `DRY_RUN_ONLY_AUTOMATIC_APPLY_REQUIRES_APPROVAL` | `YES_FOR_APPLY_NO_FOR_DRY_RUN` | `curriculum-migration-worker` | `SUPABASE_DEFAULT_CLOUDSQL_DEDICATED_ONLY` | `REQUIRED_EXISTING_GUARDED` | `REMEDIATION_REQUIRED` | `NONE` |
| 9 | `scripts/run-migrations.sh` | `d9201e7fe0f6` | `DATABASE_MIGRATION_EXECUTION` | **HIGH** | `MANUAL_CLOUD_BUILD_APPROVAL_REQUIRED` | `YES_HUMAN_AND_CSIIME` | `curriculum-migration-worker` | `SUPABASE_DEFAULT_CLOUDSQL_DEDICATED_ONLY` | `REQUIRED_EXISTING_GUARDED` | `COMPLIANT_WITH_SAFEGUARDS` | `NONE` |
| 10 | `scripts/provision-central-storage.sh` | `0cef4adc2e8f` | `INFRASTRUCTURE_STORAGE_PROVISIONING` | **HIGH** | `MANUAL_CLOUD_BUILD_APPROVAL_REQUIRED` | `YES_HUMAN_AND_CSIIME` | `curriculum-infra-provisioner` | `NONE` | `REQUIRED_EXISTING_GUARDED` | `REMEDIATION_REQUIRED` | `NONE` |
| 11 | `scripts/textbook-db/textbook-db-provision.sh` | `aba0eb15cb5e` | `TEXTBOOK_DATABASE_PROVISIONING` | **HIGH** | `MANUAL_CLOUD_BUILD_APPROVAL_REQUIRED` | `YES_HUMAN_AND_CSIIME` | `curriculum-migration-worker` | `SUPABASE_DEFAULT_CLOUDSQL_DEDICATED_ONLY` | `REQUIRED_EXISTING_GUARDED` | `REMEDIATION_REQUIRED` | `NONE` |
| 12 | `scripts/textbook-db/textbook-db-migrate.sh` | `5c861cbf66eb` | `TEXTBOOK_DATABASE_MIGRATION` | **HIGH** | `MANUAL_CLOUD_BUILD_APPROVAL_REQUIRED` | `YES_HUMAN_AND_CSIIME` | `curriculum-migration-worker` | `SUPABASE_DEFAULT_CLOUDSQL_DEDICATED_ONLY` | `REQUIRED_EXISTING_GUARDED` | `REMEDIATION_REQUIRED` | `NONE` |
| 13 | `scripts/textbook-db/textbook-policy-seed.sh` | `8438b00cf6b6` | `DATABASE_POLICY_SEEDING` | **HIGH** | `MANUAL_CLOUD_BUILD_APPROVAL_REQUIRED` | `YES_HUMAN_AND_CSIIME` | `curriculum-migration-worker` | `SUPABASE_DEFAULT_CLOUDSQL_DEDICATED_ONLY` | `REQUIRED_EXISTING_GUARDED` | `REMEDIATION_REQUIRED` | `NONE` |
| 14 | `deploy/deploy-billing-payments.sh` | `f33bf8a646a5` | `CLOUD_RUN_SERVICE_DEPLOYMENT` | **HIGH** | `MANUAL_CLOUD_BUILD_APPROVAL_REQUIRED` | `YES_HUMAN_AND_CSIIME` | `curriculum-ci-deployer` | `NONE` | `REQUIRED_EXISTING_GUARDED` | `REMEDIATION_REQUIRED` | `NONE` |
| 15 | `scripts/textbook-db/textbook-system-install.sh` | `8ca85993d6a1` | `COMPOSITE_TEXTBOOK_INSTALLATION` | **CRITICAL** | `PROHIBITED_BATCH_MANUAL_APPROVAL_ONLY` | `YES_HUMAN_AND_CSIIME` | `curriculum-migration-worker` | `SUPABASE_DEFAULT_CLOUDSQL_DEDICATED_ONLY` | `REQUIRED_EXISTING_GUARDED` | `REMEDIATION_REQUIRED` | `NONE` |
| 16 | `deploy/provision-curriculum-gcp-foundation.sh` | `c951e30e2f07` | `GCP_FOUNDATION_PROVISIONING` | **CRITICAL** | `MANUAL_CLOUD_BUILD_APPROVAL_REQUIRED` | `YES_HUMAN_AND_CSIIME` | `curriculum-infra-provisioner` | `NONE` | `REQUIRED_EXISTING_GUARDED` | `REMEDIATION_RECOMMENDED` | `NONE` |
| 17 | `deploy/provision-postgresql-databases.sh` | `c8a2e566057a` | `DATABASE_INFRASTRUCTURE_AND_MIGRATION` | **CRITICAL** | `MANUAL_CLOUD_BUILD_APPROVAL_REQUIRED` | `YES_HUMAN_AND_CSIIME` | `curriculum-migration-worker` | `SUPABASE_DEFAULT_CLOUDSQL_DEDICATED_ONLY` | `REQUIRED_EXISTING_GUARDED` | `REMEDIATION_REQUIRED` | `OVERLAP_AND_NAMING_CONFLICT` |
| 18 | `deploy/deploy-central-curriculum-textbook-databases.sh` | `714b3cc4fdd0` | `CENTRAL_CURRICULUM_TEXTBOOK_DATABASE` | **CRITICAL** | `BLOCKED_UNTIL_OVERLAP_RESOLVED` | `YES_HUMAN_AND_CSIIME` | `curriculum-migration-worker` | `SUPABASE_DEFAULT_CLOUDSQL_DEDICATED_ONLY` | `REQUIRED_EXISTING_GUARDED` | `REMEDIATION_REQUIRED` | `OVERLAP_CONFLICT_WITH_PROVISION_POSTGRESQL` |

---

## 3. Existing Scripts Requiring Remediation (Source-Verified)

1. **`scripts/provision-tenant-db.sh` (CRITICAL — Reclassified from MEDIUM read-only to HIGH mutating-unless-dry-run)**:
   - Line 61 invokes `./scripts/run-migrations.sh` (mutating SQL migrations) whenever `--dry-run` is NOT supplied.
   - **Required remediation**: Restrict automatic invocations strictly to `--dry-run`; require explicit `--apply` flag + `MIGRATION_DATABASE_URL` + CS-IIME migration approval for mutating runs.
2. **`deploy/deploy-central-curriculum-textbook-databases.sh` (CRITICAL — Overlap & Provider Guard)**:
   - Duplicates `central_curriculum` and `central_textbooks` schema provisioning, migrations, role grants, and `--seed-nerdc-baseline` already owned by `deploy/provision-postgresql-databases.sh`.
   - Defaults to `--mode=direct-postgres` without explicit Supabase-vs-Cloud-SQL provider enforcement and accepts `PGHOST`/`PGUSER`/`PGPASSWORD` fallback.
   - **Governance control enforced**: Blocked in CS-IIME (`SCRIPT_OVERLAP_CONFLICT_BLOCKED`) until overlap is formally resolved.
3. **`scripts/textbook-db/textbook-db-provision.sh`, `textbook-db-migrate.sh`, `textbook-policy-seed.sh` & `server/textbooks/governanceCli.ts` (HIGH — Credential Separation)**:
   - Wrappers and `governanceCli.ts` line 7 still fall back from `MIGRATION_DATABASE_URL` to runtime `DATABASE_URL` or `PGHOST`, violating the mandatory separation of migration credentials from runtime application credentials.
   - **Required remediation**: Enforce `MIGRATION_DATABASE_URL` strictly (and `MIGRATION_DATABASE_URL != DATABASE_URL`) for `provision`, `migrate`, and `seed`, plus explicit database provider validation.
4. **`scripts/textbook-db/textbook-db-verify.sh` (LOW — Recommended Credential Narrowing)**:
   - Confirmed strictly read-only (`SELECT`-only queries in `runVerify()`), but still reads `DATABASE_URL` / `MIGRATION_DATABASE_URL`. Recommend binding to a dedicated read-only verification role.
5. **`scripts/textbook-db/textbook-system-install.sh` (CRITICAL — Composite Un-gated Batch)**:
   - Chains `provision -> migrate -> seed -> verify` in a single un-gated command without inter-stage approval checkpoints.
   - **Governance control enforced**: Prohibited from scheduled or automated batch execution (`SCRIPT_COMPOSITE_BATCH_PROHIBITED`); execute single stages via CS-IIME + Cloud Build.
6. **`scripts/provision-central-storage.sh` (HIGH — Missing `--dry-run`)**:
   - Adopts existing GCS buckets before creating (`gcloud storage buckets describe`), but executes `gcloud storage buckets update` unconditionally with no `--dry-run` preview or retention/CORS diff inspection.
   - **Required remediation**: Add `--dry-run` default and inspect existing bucket metadata before any update.
7. **`deploy/deploy-billing-payments.sh` (HIGH — Interactive Prompt, `:latest` Secret Refs, IAM Mutation)**:
   - Uses interactive `read -r -p` confirmation, references `:latest` Secret Manager versions, and runs `gcloud secrets add-iam-policy-binding` / `gcloud run services add-iam-policy-binding`.
   - **Required remediation**: Replace `:latest` with pinned secret versions, route execution exclusively through Cloud Build controlled single-script execution with CS-IIME approval, and separate IAM bindings from service rollout.
8. **`deploy/provision-postgresql-databases.sh` (CRITICAL — Naming Discrepancy & Overlap)**:
   - Properly defaults to `--mode=supabase-postgres --dry-run` and enforces 10 schemas + Forced RLS, but defaults `CLOUD_SQL_INSTANCE=curriculum-postgres-prod` (conflicting with `curriculum-postgres-primary`) and overlaps with `deploy/deploy-central-curriculum-textbook-databases.sh`.
9. **`deploy/provision-curriculum-gcp-foundation.sh` (CRITICAL — Interactive Apply)**:
   - Safely defaults to `--dry-run` and adopts existing resources, but prompts interactively on `--apply` and mutates IAM/WIF/Secret Manager. Must remain strictly human-approved + CS-IIME-gated in Cloud Build.

---

## 4. Unresolved Architectural Conflicts

1. **Database Provisioning Script Overlap (`deploy/provision-postgresql-databases.sh` vs `deploy/deploy-central-curriculum-textbook-databases.sh`)**:
   - Both scripts manage `central_curriculum` and `central_textbooks` schemas, run overlapping SQL migrations, apply role privileges, and support `--seed-nerdc-baseline`.
   - **Interim Governance Resolution**: `deploy/provision-postgresql-databases.sh` is treated as the canonical platform-wide PostgreSQL provisioning script; `deploy/deploy-central-curriculum-textbook-databases.sh` is **BLOCKED** for automatic production execution in both `shell-script-governance.sh` and `ShellScriptGovernanceService` until formally retired or narrowed to a non-overlapping responsibility.
2. **Cloud SQL Instance Naming Discrepancy (`curriculum-postgres-prod` vs `curriculum-postgres-primary`)**:
   - `deploy/provision-postgresql-databases.sh` defaults `CLOUD_SQL_INSTANCE=curriculum-postgres-prod`, whereas `server/csiime/iamSpecificationRegistry.ts` and Phase 1 platform specs reference `curriculum-postgres-primary`.
   - **Interim Governance Resolution**: Cloud SQL operations remain blocked by default under the Supabase-default policy unless an explicit approved dedicated deployment record specifies the exact verified instance name and adopts any existing instance before creation.

---

## 5. Safeguards Enforced in Code & Cloud Build

- **Adopt-Before-Create**: CS-IIME rejects any mutating operation (`apply`, `migrate`, `seed`) on infrastructure/database scripts unless `adoptBeforeCreateVerified: true` is attested and recorded in the audit ledger. Existing manually provisioned GCP resources, Cloud Run services, buckets, secrets, and databases are never blindly replaced or deleted.
- **Database Provider Separation**:
  - `supabase_postgres` is the default shared database provider.
  - `gcp_cloudsql_dedicated` is rejected unless the reviewed approval record explicitly authorizes `allowedDatabaseProvider: 'gcp_cloudsql_dedicated'` for an approved dedicated/standalone deployment.
  - Mutating database operations require `usesSeparateMigrationCredentials: true` (migration credentials separated from runtime application credentials).
- **Single-Script Controlled Execution**: Both CS-IIME (`ShellScriptGovernanceService`) and Cloud Build (`deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml`) enforce single-script execution bound to exact SHA-256 content digest and fail closed on unset substitutions, unclassified scripts, modified scripts, batch arrays, or missing approvals.

---

## 6. IAM Change Report (Specification Only — ZERO Live IAM Mutations Performed)

No live GCP IAM policies were modified during this integration. Any future activation of the Cloud Build governance and controlled-execution triggers requires the following least-privilege IAM bindings, to be reviewed and applied under formal CS-IIME + human approval:

| Principal | Exact Permission / Role | Purpose | Resource Scope | Temporary or Permanent | Verification Method |
| --- | --- | --- | --- | --- | --- |
| `cloudbuild-governance-sa@curious-subject-477114-e4.iam.gserviceaccount.com` | `roles/logging.logWriter` | Emit structured Cloud Logging governance audit records (`SHELL_SCRIPT_GOVERNANCE_AUDIT`) from PR and scheduled audit builds | `projects/curious-subject-477114-e4` | Permanent | `gcloud projects get-iam-policy curious-subject-477114-e4 --flatten=bindings --filter="bindings.members:cloudbuild-governance-sa@*"` |
| `cloudbuild-governance-sa@curious-subject-477114-e4.iam.gserviceaccount.com` | `roles/storage.objectCreator` (scoped exclusively to governance audit log bucket) | Upload immutable Markdown/TSV/JSON governance audit artifacts from scheduled Cloud Build audits | `projects/_/buckets/curriculum-governance-audit-logs` | Permanent | `gcloud storage buckets get-iam-policy gs://curriculum-governance-audit-logs` |
| `cloudbuild-verification-sa@curious-subject-477114-e4.iam.gserviceaccount.com` | `roles/run.viewer`, `roles/cloudbuild.builds.viewer`, `roles/logging.logWriter` | Execute verified read-only verification scripts (`verify-cloud-run-jobs.sh`, `verify-gcp-domain-separation.sh`, `verify-csiime-governed-readiness.sh`) with zero mutate permissions | `projects/curious-subject-477114-e4` | Permanent | `gcloud projects get-iam-policy` + dry-run verification confirming zero `*.create`/`*.update`/`*.delete` permissions |
| `curriculum-migration-worker@curious-subject-477114-e4.iam.gserviceaccount.com` | `roles/secretmanager.secretAccessor` (migration credential secret ONLY), `roles/cloudsql.client` (only when dedicated Cloud SQL approved), `roles/logging.logWriter` | Execute approved single-script database migrations (`run-migrations.sh`, `provision-cf-hr.sh`, `provision-sirat-auth.sh`, `provision-tenant-db.sh --apply`, `textbook-db-*`) using separate migration credentials | Scoped exclusively to migration Secret Manager resource(s) and approved dedicated Cloud SQL instance if applicable | Permanent (Cloud SQL binding temporary/per-dedicated-deployment) | `gcloud secrets get-iam-policy` confirming runtime `DATABASE_URL` secret is NOT bound and `MIGRATION_DATABASE_URL` is isolated |
| `curriculum-infra-provisioner@curious-subject-477114-e4.iam.gserviceaccount.com` | Narrowed existing provisioner roles (`roles/storage.admin` scoped to approved bucket prefix or CS-IIME-approved foundation scope) + `roles/logging.logWriter` | Execute human+CS-IIME-approved single-script infrastructure provisioning (`provision-central-storage.sh`, `provision-curriculum-gcp-foundation.sh`) exclusively via controlled Cloud Build trigger | `projects/curious-subject-477114-e4` (resource-scoped per approval record) | Permanent for bucket ops; Temporary/JIT via PIAM for foundation IAM/WIF ops | CS-IIME IAM Change Register verification + `scripts/verify-csiime-governed-readiness.sh --mode=production --json` |
| `backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` (existing) | `roles/cloudbuild.builds.editor` (scoped ONLY to `shell-script-controlled-execution` trigger via IAM condition `resource.name.endsWith('/triggers/shell-script-controlled-execution')`) — OPTIONAL if live Cloud Build API dispatch is enabled from CS-IIME | Allow CS-IIME (`unified-backend`) to submit approved single-script Cloud Build runs without granting direct shell execution or broad project-wide build permissions | Single trigger `projects/curious-subject-477114-e4/locations/europe-west1/triggers/shell-script-controlled-execution` | Permanent (conditional binding) | `gcloud projects get-iam-policy` verifying IAM condition restricts principal to the single controlled-execution trigger and zero direct infra mutate roles |
| **Forbidden Runtime Identities** (`vertex-express@*`, `cs-frontend-runtime@*`, `cf-frontend-runtime@*`) | **NONE — EXPLICITLY DENIED** | Prevent frontend or legacy runtime identities from ever running repository shell scripts | N/A | Permanent Deny / Enforcement in CS-IIME & Cloud Build | Verified by `ShellScriptGovernanceService` unit/integration tests and Cloud Build runtime-SA assertions |
