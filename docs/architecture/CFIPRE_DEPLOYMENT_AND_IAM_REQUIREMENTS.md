# CFIPRE Deployment & IAM Requirements

## 1. Execution Identities & Least-Privilege Boundaries
No production IAM policy was modified during this implementation. Before live production activation, verify the following separated service accounts and roles:

| Principal | Business Purpose | Exact Permissions / Roles | Resource Scope | Duration | Verification Procedure |
|---|---|---|---|---|---|
| `backend-runtime@<project>.iam.gserviceaccount.com` | Serves Cloud Run runtime APIs (non-owner PostgreSQL runtime role `curriculum_runtime` with `NOBYPASSRLS`) | `roles/cloudsql.client`, `roles/secretmanager.secretAccessor` (runtime URL + control-plane secret ONLY) | Target project & runtime secrets only | Permanent | Verify `rolsuper=f`, `rolbypassrls=f`, zero access to `control_plane.authorization_context_keys` |
| `curriculum-migration-worker@<project>.iam.gserviceaccount.com` | Executes versioned SQL migrations via `server/db/migrate.ts` | `roles/cloudsql.client`, `roles/secretmanager.secretAccessor` (`curriculum-postgres-migration-url` ONLY) | Target Cloud SQL instance & migration secret | Permanent | Run `scripts/run-migrations.sh --dry-run` under Workload Identity |
| `curriculum-script-executor@<project>.iam.gserviceaccount.com` | Runs allowlisted verification/storage scripts via Cloud Run Jobs | `roles/storage.admin` (scoped to tenant bucket prefix), `roles/run.viewer` | Target project buckets & Cloud Run Jobs | Permanent | Run `scripts/verify-cloud-run-jobs.sh` and inspect IAM bindings |
| `curriculum-ci-deployer@<project>.iam.gserviceaccount.com` | GitHub Actions WIF deployer (no user refresh tokens in GitHub Secrets) | `roles/run.developer`, `roles/artifactregistry.writer`, `roles/iam.serviceAccountUser` (on runtime SAs) | Target project only | Permanent | Verify WIF OIDC provider claim restrictions in GCP IAM |

## 2. Deployment & CI Safety Rules
- **Workload Identity Federation (WIF)** only for GitHub Actions — never store static user refresh tokens in GitHub Secrets.
- **No Production Mutations in CI**: Ordinary CI runs unit/integration tests and dry-run plans only.
- **PIAM Required for Privileged Operations**: Creating a new customer GCP project, Cloud Billing association, privileged payment-provider credential onboarding, and production infrastructure `--apply` scripts strictly require independent PIAM approval bound to the immutable `contractHash`.
