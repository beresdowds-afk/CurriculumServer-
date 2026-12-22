# Production Security and IAM Matrix

**Project:** `curious-subject-477114-e4` (`797788066041`) | **Region:** `europe-west1`  
**Core Invariants:** Zero static service-account keys, zero project-wide `roles/owner` or `roles/editor` on runtime/CI identities, zero GitHub Actions execution credentials, zero direct DB access from frontends, and strict `--ingress=internal` on `unified-backend` and `curriculum-scme`.

---

## 1. Authoritative Identity & Least-Privilege Role Matrix

| Service Account | Category | Permitted Scope | Forbidden Scope | Live Audit Status |
| :--- | :--- | :--- | :--- | :---: |
| `cs-frontend-runtime` | Runtime (`curriculum-server`) | Cloud Run Invoker (`unified-backend` via OIDC), Logging | Direct DB, Secret Manager DB URLs, Cloud Build | `BLOCKED_LIVE_AUTHORIZATION` |
| `cf-frontend-runtime` | Runtime (`curriculum-flow`) | Cloud Run Invoker (`unified-backend` via OIDC), Logging | Direct DB, Secret Manager DB URLs, Cloud Build | `BLOCKED_LIVE_AUTHORIZATION` |
| `backend-runtime` | Runtime (`unified-backend`) | Scoped Secret Manager accessor, KMS audit signer, Cloud Run Invoker (`curriculum-scme`), Vertex AI SA token creator, GCS bucket access | Project Owner/Editor, Cloud Build trigger mutation, raw school Cloud SQL admin | `BLOCKED_LIVE_AUTHORIZATION` |
| `scme-runtime` | Runtime (`curriculum-scme`) | Scoped SCME Secret Manager accessor, SCME KMS master key encrypt/decrypt, SCME DB role | Public ingress, frontend invocation, non-SCME secrets | `BLOCKED_LIVE_AUTHORIZATION` |
| `curriculum-ci-deployer` | CI/CD Deployer (Cloud Build) | `artifactregistry.writer` (`curriculum-registry`), `run.developer` (4 core services), `iam.serviceAccountUser` (4 runtime SAs), `logging.logWriter` | Application runtime identity, PR builds | `BLOCKED_LIVE_AUTHORIZATION` |
| `scme-build-validator` | Read-Only CI Validator | Read-only validation, PR & main checks, PG17 ephemeral container test, Logging | Cloud Run deploy, Artifact Registry push, IAM/Secret mutation | `BLOCKED_LIVE_AUTHORIZATION` |
| `curriculum-infra-provisioner` | CS-IIME Privileged Infra | Scoped CS-IIME adapter execution under PIAM + human approval | Unapproved execution, runtime hosting | `BLOCKED_LIVE_AUTHORIZATION` |
| `curriculum-script-executor` | Shell Governance Worker | Single-script approved Cloud Build runs (`shell-script-controlled-execution`) | Batch scripts, unreviewed scripts | `BLOCKED_LIVE_AUTHORIZATION` |
| `curriculum-migration-worker` | Migration Worker | Scoped `MIGRATION_DATABASE_URL` access during approved migration jobs | Serving runtime traffic | `BLOCKED_LIVE_AUTHORIZATION` |
| `vertex-express` (Legacy) | Legacy / Pending Detach | None for new workloads; retain until live IAM evidence confirms detachment | All Cloud Build & new Cloud Run services | `BLOCKED_LIVE_AUTHORIZATION` |

---

## 2. Application & Control-Plane Security Controls Matrix

| Control Area | Authoritative Repository Enforcement | Verification Evidence |
| :--- | :--- | :--- |
| Cloud Build Substitution Tampering | 21-key contract-bound allowlist (`server/csiime/cloudBuildSubmissionAdapter.ts`) | `productionReadinessCompletion.test.ts` (21 negative tests, 0 API calls on failure) |
| Shell Script Integrity & Replay | 18/18 SHA-256 baseline + atomic synchronous `CONSUMED` claim (`shellScriptGovernanceService.ts`) | `shell-script-governance.sh check`, concurrent `Promise.all` replay test |
| PIAM Independence & SoD | Independent adapter (`UnavailablePiamVerificationAdapter` fail-closed), SoD (`approvedBy !== requestedBy`), AI/bot/SA approver blocking | `stage41To43Remediation.test.ts`, `p1PiamVerification.test.ts`, `scripts/piam-governance/*.test.mjs` |
| Tenant Isolation & Forced RLS | Parameterized `pg` queries, signed `app.authorization_context` GUC, non-owner runtime role, `FORCE ROW LEVEL SECURITY` | `test:migrations:static`, `server/db/*.test.ts` (live PG17 replay pending Cloud Build worker) |
| Internal Network Segmentation | `run.googleapis.com/ingress: internal` on `unified-backend` & `curriculum-scme`; `FORBIDDEN_INTERNAL_INGRESS_WEAKENING` planner guard | `executionPlanner.ts`, `stage41To43Remediation.test.ts` |
| Secrets & Log Hygiene | Secret Manager refs only, `redactSensitiveOutput()`, zero secrets printed or committed | `server/p3SecurityIntegrity.test.ts`, `cloudBuildSubmissionAdapter.ts` |
| Dependency & Container Hygiene | Lockfile audit during CI (`validation.cloudbuild.yaml`), non-root multi-stage Dockerfiles, immutable `@sha256` digests | `deploy/cloud-build/validation.cloudbuild.yaml` |
