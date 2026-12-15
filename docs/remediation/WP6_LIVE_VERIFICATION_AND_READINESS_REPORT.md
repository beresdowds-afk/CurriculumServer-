# WP6 Live Verification and Production Readiness Report

- **Repository**: `beresdowds-afk/CurriculumServer-`
- **GCP Project & Region**: `curious-subject-477114-e4` (`europe-west1`)
- **Production Readiness Classification**: **`PRODUCTION READINESS NOT VERIFIED`**
- **P3 Readiness Script (`scripts/verify-p3-production-readiness.ts --json`)**:
  - Exit Code: `2`
  - Summary: **`6 PASS`**, **`0 FAIL`**, **`0 BLOCKED`**, **`9 NOT_VERIFIED`**
  - `productionSignOffEligible`: **`false`**

---

## 1. Honest Offline Verification Boundary

This AI Studio workspace does not contain live network access or credentials for GCP, GitHub API, PostgreSQL/Supabase/Cloud SQL, Docker daemon, Prembly, or payment service providers (`psql`, `postgres`, `docker`, `gcloud`, and `gh` binaries are absent). Accordingly:

- **Offline code, migration static analysis, build, security, and transactional persistence tests**: **VERIFIED PASS**.
- **Live infrastructure, live PostgreSQL 16 execution, live Cloud Build / Cloud Run deployment, live WIF/IAM, live custom domain routing, live PIAM, live Prembly, and live PSP settlement**: **`NOT_VERIFIED`**.
- **Production safety invariants preserved**:
  - `BILLING_PAYMENTS_LIVE_ENABLED=false`
  - `PREMBLY_LIVE_VERIFIED=false`
  - Zero live deployments, zero GCP/IAM/trigger modifications, zero `.git/` reconstruction, and zero live database mutations occurred.

---

## 2. Exact P3 Readiness Matrix (`15` Checks)

| Check ID | Check Name | Status | Basis |
|---|---|---|---|
| `P3-01` | Live PIAM verification endpoint & token | `NOT_VERIFIED` | Offline runtime; Secret Manager binding & live probe required |
| `P3-02` | Secret hygiene & no static credentials in code/workflows | `PASS` | Static audit verified zero hardcoded production secrets |
| `P3-03` | WIF trust-chain & attribute condition validation | `NOT_VERIFIED` | Static workflow verified (`0` static keys, SHA-pinned); live GCP IAM query required |
| `P3-04` | Deployer IAM permission compliance | `NOT_VERIFIED` | Static workflow enforces `curriculum-ci-deployer`; live GCP IAM & key-count query required |
| `P3-05` | Protected GitHub environment verification | `NOT_VERIFIED` | Workflows declare protected environments; live GitHub API check required |
| `P3-06` | Service account identity reconciliation | `PASS` | All `4` Cloud Run manifests & `4` workflows reconciled to canonical runtime SAs |
| `P3-07` | Database connectivity & runtime permissions | `NOT_VERIFIED` | `DATABASE_URL` absent; live non-owner `NOSUPERUSER`/`NOBYPASSRLS` check required |
| `P3-08` | Migration checksum integrity | `NOT_VERIFIED` | `83` deterministic local migrations verified; live `schema_migrations` comparison required |
| `P3-09` | Migration `060` verification & schema readiness | `NOT_VERIFIED` | Migration `060` on disk (`sha256=7716cb97...`); live `applied_verified` check required |
| `P3-10` | Frontend-to-backend API routing | `NOT_VERIFIED` | SSRF-safe reverse proxies wired; live custom-domain HTTPS probes required |
| `P3-11` | Persistent sync end-to-end functionality | `NOT_VERIFIED` | Migration `063` `FORCE RLS` & service wired; live `/api/v1/sync/push` -> `poll` required |
| `P3-12` | CORS allowlist enforcement | `PASS` | Strict production origin allowlist & `Vary: Origin` verified |
| `P3-13` | Health endpoint compliance | `PASS` | Distinct `/healthz`, `/livez`, `/readyz`, `/api/v1/health/dependencies` verified |
| `P3-14` | Critical route auth & tenant isolation | `PASS` | CS-TAME forged-header gateway, auth sync guard, `FORCE RLS` verified in code |
| `P3-15` | Fail-closed security dependency handling | `PASS` | PIAM, CS-IIME, Sync, Frontend proxy, and all `14` persistence engines fail closed (`503`) |

---

## 3. Mandatory Operator Live Verification Runbook (Before Production Sign-Off)

Execute in an authenticated operator environment with `gcloud`, `gh`, `docker`, and non-owner + migrator PostgreSQL 16 credentials:

1. **Git Reconciliation & Clean Review Branch**:
   - Reconcile workspace changes onto a clean Git branch derived from authoritative `origin/main` (`6c6062e01f6048bdb7d01f79fe4f51f70e6ba206`) with zero unintended files or secrets.
2. **Live PostgreSQL 16 Verification (Supabase Default & Cloud SQL Standalone)**:
   - Run `npm run db:migrate` (migrator role) and `npm run db:migrate:status` -> verify all `83` migrations applied (including `060` `applied_verified`, `063`, and `083`), zero checksum drift.
   - Verify runtime role has `NOSUPERUSER`, `NOBYPASSRLS`, and `REVOKE ALL` on `authorization_context_keys`, `anon`, and `authenticated`.
   - Run `DATABASE_URL=<non-owner-runtime-url> TEST_DATABASE_URL=<test-pg16-url> npm test` and `npm run test:postgres:acceptance` -> confirm all `25` live-PG tests transition from `skipped` to `PASS` and all `7` engines persist across real process restarts.
3. **Docker Build & Runtime Hygiene Verification**:
   - Build all `5` images (`apps/unified-backend/Dockerfile`, `apps/curriculum-server/Dockerfile`, `apps/curriculum-flow/Dockerfile`, `apps/billing-payments/Dockerfile`, `apps/payment-provider-provisioner/Dockerfile`) and confirm `public/assets/aistudio` and `*.test.ts` are absent from image filesystems.
4. **Live GCP WIF, IAM, GitHub Environments & Cloud Build Trigger (`P3-03`, `P3-04`, `P3-05`)**:
   - `gcloud iam workload-identity-pools providers describe github-actions-provider --project=curious-subject-477114-e4 --location=global --workload-identity-pool=github-actions-pool`
   - `scripts/verify-csiime-governed-readiness.sh --mode=production`
   - `gh api repos/beresdowds-afk/CurriculumServer-/environments/production` and `/environments/csiime-privileged-production`
   - Provision & test Cloud Build trigger for `_DEPLOY_TARGET=unified-backend` in `europe-west1`.
5. **Live Service, PIAM, Sync & Custom Domain Probes (`P3-01`, `P3-10`, `P3-11`)**:
   - Bind `CSIIME_PIAM_VERIFY_ENDPOINT` and `CSIIME_PIAM_API_TOKEN` via Secret Manager; probe `/healthz`, `/readyz`, `/api/v1/health/dependencies`.
   - Probe `https://curriculumserver.com.ng/api/v1/health` and `https://curriculumflow.com.ng/api/v1/health` + unauthorized `Origin` CORS rejection.
   - Execute authenticated `/api/v1/sync/push` -> `/api/v1/sync/poll` roundtrip.
   - Re-run `npx tsx scripts/verify-p3-production-readiness.ts --json` and require `15 PASS`, `0 FAIL`, `0 BLOCKED`, `0 NOT_VERIFIED`, `productionSignOffEligible: true`.
6. **Separate Controlled External Activations (Post-Sign-Off Only)**:
   - Keep `BILLING_PAYMENTS_LIVE_ENABLED=false` and `PREMBLY_LIVE_VERIFIED=false` until dedicated sandbox verification, CS-SCME credential registration, and explicit written operator approval.
