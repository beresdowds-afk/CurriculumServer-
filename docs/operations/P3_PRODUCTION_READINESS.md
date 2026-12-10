# Priority 3 — Operational Health Taxonomy & 15-Check Production Readiness Specification

- **Evaluator Module**: `server/security/p3ProductionReadiness.ts`
- **CLI Runner**: `npx tsx scripts/verify-p3-production-readiness.ts [--json]`
- **Super-Admin Endpoint**: `GET /api/v1/server/admin/readiness/p3` (requires verified super-admin session)

---

## 1. Distinct Health & Readiness Endpoint Semantics

Health endpoints are strictly separated so Cloud Run startup/liveness probes never mask broken dependencies and readiness probes never falsely report healthy when critical dependencies are missing.

| Endpoint | Services | Purpose | Success (`200`) Condition | Failure (`503`) Condition |
|---|---|---|---|---|
| `GET /healthz`, `GET /livez` | `unified-backend`, `curriculum-server`, `curriculum-flow` | Process liveness | Express event loop responsive | Process unresponsive / shutting down |
| `GET /readyz`, `GET /api/v1/readyz` | `unified-backend` | Serving readiness | PostgreSQL connected, required schema present, Migration 060 applied & checksums valid | DB unconfigured/unreachable, checksum mismatch, missing Migration 060 or required tables |
| `GET /readyz` | `curriculum-server`, `curriculum-flow` | Frontend proxy readiness | `UNIFIED_BACKEND_URL` configured and passes strict URL validation | `UNIFIED_BACKEND_URL` missing or invalid |
| `GET /api/v1/health/dependencies` | `unified-backend` | Detailed dependency health | All critical dependencies ready (`database`, `migrations`, `migration060`, `piam`, `corsPolicy`) | Any dependency degraded (`503` with per-dependency structured status) |
| `GET /api/v1/server/admin/readiness/p3` | `unified-backend` | Authoritative 15-check P3 assessment | Always returns structured JSON report; HTTP `200` only when `overallStatus === 'READY_FOR_PRODUCTION'`, else `503` | Any `FAIL`, `BLOCKED`, or `NOT_VERIFIED` check prevents sign-off |

---

## 2. Machine-Readable 15-Check Production Readiness Matrix

Every check emits `{ checkId, name, status, timestamp, evidence, failureReason, affectedService, recommendedRemediation }` where `status` is strictly `PASS | FAIL | BLOCKED | NOT_VERIFIED`.

| Check ID | Check Name | Affected Service | Verification Mode in Repo Sandbox | Verification Mode in Live Production |
|---|---|---|---|---|
| `P3-01` | PIAM connectivity and authentication | `unified-backend / csiime` | `NOT_VERIFIED` unless live PIAM env + probe succeeds | Probes `CSIIME_PIAM_VERIFY_ENDPOINT` health + auth |
| `P3-02` | PIAM approval replay protection | `unified-backend / csiime` | `PASS` (Migration 063 + `PostgresPiamApprovalConsumptionStore` verified in repo) | Plus live `control_plane.piam_approval_consumptions` table verification |
| `P3-03` | WIF trust-chain and attribute condition validation | `gcp-iam / github-actions` | `NOT_VERIFIED` (requires live `gcloud` WIF policy input) | Validates `github-actions-pool`/`github-actions-provider` exact repo condition |
| `P3-04` | Deployer IAM permission compliance | `gcp-iam / deployer` | `NOT_VERIFIED` (requires live IAM/keys input) | Validates 0 user keys, no broad roles, required roles present, not attached to Cloud Run |
| `P3-05` | Protected GitHub environment verification | `github-actions / environments` | `NOT_VERIFIED` (requires live GitHub Environments API input) | Verifies `production` & `csiime-privileged-production` reviewers & branch protection |
| `P3-06` | Service account identity reconciliation | `cloud-run / all-services` | `PASS` (audits all 4 manifests + 4 workflows) | Same + cross-checked against live Cloud Run revisions |
| `P3-07` | Database connectivity and runtime permissions | `unified-backend / postgresql` | `NOT_VERIFIED` (no live DB in sandbox) | Live `SELECT 1`, `NOSUPERUSER`, `NOBYPASSRLS`, key revocation |
| `P3-08` | Migration checksum integrity | `unified-backend / migrations` | `NOT_VERIFIED` (63 local migrations verified; live DB comparison needs PostgreSQL) | Read-only SHA-256 comparison vs `control_plane.schema_migrations` |
| `P3-09` | Migration 060 verification and schema readiness | `unified-backend / migrations` | `NOT_VERIFIED` (Migration 060 SQL verified on disk; live status needs PostgreSQL) | Verifies `applied_verified` + all 7 `control_plane.cs_tame_*` tables |
| `P3-10` | Frontend-to-backend API routing | `curriculum-server & curriculum-flow` | `NOT_VERIFIED` (proxy code verified; live HTTPS custom domain probe needed) | Live HTTPS verification across `curriculumserver.com.ng` and `curriculumflow.com.ng` |
| `P3-11` | Persistent sync end-to-end functionality | `unified-backend / sync` | `NOT_VERIFIED` (Migration 063 FORCE RLS + `PersistentSyncService` wired; live DB roundtrip needed) | Live authenticated `/api/v1/sync/push` -> `/api/v1/sync/poll` roundtrip |
| `P3-12` | CORS allowlist enforcement | `unified-backend / cors` | `PASS` (canonical allowlist, rejects `*`/`null`/untrusted origins, `Vary: Origin`) | Same + live `OPTIONS` preflight probe |
| `P3-13` | Health endpoint compliance | `unified-backend, curriculum-server, curriculum-flow` | `PASS` (distinct `/healthz`, `/livez`, `/readyz`, `/api/v1/health/dependencies`) | Live HTTP probe verification across all services |
| `P3-14` | Critical route authentication and tenant isolation | `unified-backend / auth-rls` | `PASS` (CS-TAME forged-header/tenant gateway, sync principal guard, FORCE RLS) | Live FORCE RLS verification via `npm run test:postgres:acceptance` |
| `P3-15` | Fail-closed enforcement on security dependency failures | `all-services` | `PASS` (PIAM, CS-IIME DB, Sync DB, and frontend proxy all fail closed with 503/403) | Live dependency outage verification |

---

## 3. Exit Code Contract (`scripts/verify-p3-production-readiness.ts`)

- `0`: `READY_FOR_PRODUCTION` — all 15 checks `PASS`; eligible for production sign-off.
- `1`: `BLOCKED_SECURITY_OR_INTEGRITY_FAILURE` — one or more checks reported `FAIL` or `BLOCKED`; release must be halted immediately.
- `2`: `NOT_VERIFIED_FOR_PRODUCTION` — zero failures/blockers, but one or more live checks remain `NOT_VERIFIED`; live operator verification is required before sign-off.
