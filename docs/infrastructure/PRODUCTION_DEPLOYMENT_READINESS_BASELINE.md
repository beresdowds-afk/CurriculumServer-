# Production Deployment Readiness Baseline

**Generated:** 2026-12-29  
**Target Repository:** `beresdowds-afk/CurriculumServer-` (`main`)  
**Workspace Inspected:** `/app/applet` (**NOTE:** `.git` metadata is absent in this workspace — branch, commit SHA, clean-tree status, and `origin/main` ancestry are **NOT VERIFIED** locally.)  
**Target GCP Project:** `curious-subject-477114-e4` (`797788066041`)  
**Region:** `europe-west1`  
**Artifact Registry:** `europe-west1-docker.pkg.dev/curious-subject-477114-e4/curriculum-registry`  
**Production Readiness Verdict:** `NOT READY — EXTERNAL INFRASTRUCTURE VERIFICATION REQUIRED` (`SCME COMMISSIONING REQUIRED`)

---

## 1. Purpose and Scope

This baseline records the verified repository state and remediation outcome for:
1. Canonical PostgreSQL migration governance (`097`–`107`, plus `108` present in workspace).
2. Google Cloud Build source provenance, manual-vs-trigger separation, and deployer/runtime identity separation.
3. SCME dedicated Cloud SQL PostgreSQL 17 topology reconciliation and fail-closed 15-point commissioning gate verification.
4. Gated, separately authorized production deployment sequencing (Stages A–G).

No live infrastructure mutations were executed during this baseline remediation (zero production migrations, zero Cloud Run deployments, zero IAM/SA modifications, zero trigger updates, zero Secret Manager writes, zero Cloud SQL provisioning, zero SCME commissioning).

---

## 2. Database Allocation Architecture (Preserved)

| Workload | Authoritative Store | Runtime Connectivity | Migration Connectivity | Status |
|---|---|---|---|---|
| Central Control Plane (`control_plane`, `production`, `attendance`, `central_*`) | Supabase PostgreSQL 17 | Supavisor transaction pool (`:6543`) | Direct / session-capable (`:5432`) only; `:6543` rejected by `supabasePostgresAdapter.ts` | Repo `PASS` / Live `NOT VERIFIED` |
| Standalone School Instances | Dedicated school PostgreSQL DBs (where provisioned) | Per-school tenant runtime pool | Direct / session-capable only | Live `NOT VERIFIED` |
| Sovereign Credential & Messaging Engine (`curriculum-scme`) | Dedicated Google Cloud SQL PG17 (`curriculum-scme-postgres`, DB `curriculum_scme`, `private_ip_only`) | `scme_runtime_user` via `curriculum-scme-postgres-runtime-url` (pool max 3, maxScale 6) | Separate admin/migration runner on `curriculum-scme-postgres` | Repo `PASS` / Live `BLOCKED` |

---

## 3. Repository vs. Live Infrastructure Control Classification

| Area | Control / Check | Classification | Verification Result |
|---|---|---|---|
| Migrations | Canonical registry `2026.12.29-m108` (`001`–`108`, 0 gaps, 0 unregistered) | `STRUCTURALLY_VALIDATED` | `PASS` |
| Migrations | Static verifier (`verify-migrations-static.ts`) incl. registry cross-check & `105`–`108` RLS audits | `STRUCTURALLY_VALIDATED` | `PASS` |
| Migrations | Live PostgreSQL 17 replay / Supabase `schema_migrations` watermark | `LIVE_VERIFICATION_REQUIRED` | `NOT VERIFIED` |
| Migrations | Migrations `105`/`106` append-only `BEFORE UPDATE OR DELETE` audit triggers | `FORWARD_ONLY_HARDENING_BACKLOG` | `WARNING` (recommend Migration `109`) |
| CI/CD Authority | Zero `.github/workflows` files; 12 Cloud Build pipelines verified (`verify:cicd-authority`) | `STRUCTURALLY_VALIDATED` | `PASS` |
| Cloud Build Provenance | Default `_TRIGGER_CONTEXT: manual`, `_MANUAL_DEPLOY_APPROVED: 'false'`, `_APPROVAL_REF: UNSET`, no `:-main` fallback, `git rev-parse HEAD` & `git status --porcelain` checks | `STRUCTURALLY_VALIDATED` | `PASS` |
| Cloud Build Local Repo Git | `/app/applet` git branch, commit SHA, cleanliness, `origin/main` ancestry | `EXTERNAL_GIT_CHECK_REQUIRED` | `NOT VERIFIED` (no `.git`) |
| IAM & Deployer | Live GCP IAM bindings on `curriculum-ci-deployer` & runtime SAs | `LIVE_VERIFICATION_REQUIRED` | `NOT VERIFIED` |
| Cloud Run Deployment | Live Cloud Run revisions, ingress, health probes, domain mappings | `LIVE_VERIFICATION_REQUIRED` | `NOT VERIFIED` |
| SCME Gate | Fail-closed 15-point gate, PIAM signature/SoD enforcement, dedicated topology metadata | `STRUCTURALLY_VALIDATED` | `PASS` (5 static controls) |
| SCME Live Commissioning | Dedicated PG17 `curriculum-scme-postgres`, KMS, secrets, internal ingress, OIDC, PIAM approval | `LIVE_VERIFICATION_REQUIRED` | `BLOCKED` (10 live/PIAM controls) |

---

## 4. Measured Validation Evidence (2026-12-29)

- `npm run test:migrations:static`: **PASS** (`108` disk migrations, `108` registered, `0` unregistered, `0` missing, `0` duplicate versions, `supabaseCompatible: true`; non-blocking frozen warnings for `051`/`054`/`057`/`080` and follow-up hardening notes for `105`/`106`).
- `npm run verify:cicd-authority`: **PASS** (`12` Cloud Build pipelines, `0` GitHub workflow files, `0` invariant violations, `14` invariants enforced).
- Targeted Node test suite (`cloudBuildDeploymentPipeline`, `cloudBuildValidationPipeline`, `productionReadinessCompletion`, `stage41To43Remediation`, `fiveSuitesProvisioningAcceptance`, `scmeStandaloneExtraction`, `productionReadinessEvidenceIntegrity`, `releasePipelineGovernance`): **97/97 PASS** (`0` failures, `0` skipped).
- TypeScript build & lint verification results are recorded in the final turn output after co-executing `compile_applet` and `lint_applet`.
