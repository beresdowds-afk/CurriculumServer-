# Production Deployment Sequence

**Strict Rule:** Never deploy downstream workloads before upstream prerequisites are independently verified live. Every production mutation requires CS-IIME + PIAM + Cloud Build governance.

---

## Stage 0 — Repository & Static Governance Gate (Completed in Workspace)
1. Confirm `npm run verify:cicd-authority`, `npm run verify:production-gate`, `npm run lint:eslint`, `npm run typecheck`, `npm run build:all`, `npm run test:migrations:static`, and `bash scripts/governance/shell-script-governance.sh check --baseline scripts/governance/reviewed-script-baseline.json` all pass.
2. Confirm `0` `.github/workflows/*.yml` files exist and `CANONICAL_MIGRATION_REGISTRY_VERSION === '2026.12.20-m090'`.

## Stage 1 — Read-Only Live GCP Discovery & Prerequisite Confirmation (Batch A)
1. Verify project identity (`curious-subject-477114-e4` / `797788066041`) and active billing.
2. Run `GCP_LIVE_READONLY_AUTHORIZED=true npx tsx scripts/gcp-acceptance/verify-live-gcp-readonly.ts` to classify all 18 GCP APIs (`LIVE_ENABLED_VERIFIED` vs `LIVE_DISABLED_VERIFIED`).
3. Inspect existing IAM policies, service accounts (zero static keys), Secret Manager metadata (confirming `curriculum-control-plane-secret` and sibling secrets exist), Cloud KMS key rings, Artifact Registry `curriculum-registry`, VPC connector/egress, and Cloud Build triggers.

## Stage 2 — Ephemeral PostgreSQL 17 Validation & Cloud Build Connectivity (Batch B — Non-Production)
1. Run `deploy/cloud-build/validation.cloudbuild.yaml` via Cloud Build (`scme-build-validator`) to execute Docker container builds and live PostgreSQL 17 migration + Forced RLS replay (`001–090`) via `npm run test:postgres:acceptance`.
2. Run the 14-step Cloud Build connectivity suite in non-mutating live validation mode (`npx tsx scripts/cloudbuild/test-cloud-build-connectivity.ts --mode=live`) from an authorized GCP environment.
3. Verify external PIAM endpoint handshake and signature verification (closing `GOV-02`).

## Stage 3 — Core Database Migrations & Internal Backend Rollout (Batch C — Approval Required)
1. Obtain PIAM + human approval for central Supabase PostgreSQL migration verification (`MIGRATION_DATABASE_URL` separate from `DATABASE_URL` Supavisor runtime role).
2. Confirm `curriculum-control-plane-secret`, `curriculum-postgres-runtime-url`, OIDC secrets, and Cloud KMS signing permissions for `backend-runtime`.
3. Trigger `unified-backend-deploy` (`curriculum-ci-deployer`, `--ingress=internal`, `--no-allow-unauthenticated`).
4. Run private internal connectivity probe (`scripts/gcp-acceptance/verify-private-backend-connectivity.ts`) from VPC / private worker pool.

## Stage 4 — Public Frontend Rollout & End-to-End Surface Verification (Batch C)
1. Trigger `curriculum-server-deploy` (`cs-frontend-runtime`) and `curriculum-flow-deploy` (`cf-frontend-runtime`).
2. Verify domain mappings and managed TLS for `curriculumserver.com.ng` and `curriculumflow.com.ng` (plus `www` mappings) without altering live DNS records unless separately approved.
3. Confirm frontend-to-backend OIDC proxying over internal VPC routing and zero direct database access from frontends.

## Stage 5 — Standalone `curriculum-scme` Commissioning (Strictly Blocked Until ADR + 9-Gate Checklist)
1. Ratify `ADR-SCME-DB-001` (`UNRESOLVED_ARCHITECTURE_DECISIONS.md`).
2. Satisfy all 9 hard gates in `SCME_PRODUCTION_COMMISSIONING_CHECKLIST.md`.
3. Only after human commissioning approval is recorded, enable `curriculum-scme-deploy` (`--ingress=internal`, `--no-allow-unauthenticated`), verify backend-to-SCME OIDC + KMS + Secret Manager + tenant isolation, and cut over `unified-backend` `SCME_SERVICE_URL`.

## Stage 6 — 72-Hour Continuous Soak Test & Operational Sign-Off
1. Execute `72_HOUR_PRODUCTION_SOAK_TEST_PLAN.md` with monitoring, alerting, backup/PITR drill, and revision rollback drill.
2. Re-run `evaluateProductionReadinessGate` with verified live evidence references before declaring full production acceptance.
