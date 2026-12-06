# CFIPRE API Contracts (`/api/v1/cfipre`)

All routes are implemented in `server/cfipre/routes.ts` and mounted under `/api/v1/cfipre` in `server.ts`. No endpoint exposes raw secrets or database connection strings.

| Group | Method & Path | Auth / RBAC | Purpose | Key Error Codes |
|---|---|---|---|---|
| Applications | `GET /applications` | Authenticated | List applications & application suites | `401 UNAUTHENTICATED` |
| Applications | `GET /applications/:applicationId` | Authenticated | Get application metadata | `404 APPLICATION_NOT_FOUND` |
| Applications | `GET /applications/:applicationId/templates` | Authenticated | List templates for application | `404 APPLICATION_NOT_FOUND` |
| Features | `GET /features` | Authenticated | List F0 + F1–F15, refactoring manifest & CF-HR audit | `401 UNAUTHENTICATED` |
| Features | `GET /features/:featureId` | Authenticated | Resolve canonical or legacy alias ID | `404 FEATURE_NOT_FOUND` |
| Features | `GET /features/:featureId/dependencies` | Authenticated | Mandatory/optional deps, shared services, migrations, scripts | `404 FEATURE_NOT_FOUND` |
| Features | `GET /features/:featureId/compatibility` | Authenticated | Supported apps, conflicts, F0–F15 catalog link & historical F1–F17 traceability | `404 FEATURE_NOT_FOUND` |
| Features | `POST /features/discover` | Authenticated | Natural-language feature & suite discovery | `400 INVALID_DISCOVERY_QUERY` |
| Compositions | `POST /compositions/resolve` | Authenticated | Resolve multi-app, suite, feature, NL & sub-capability graph | `422` on invalid composition |
| Compositions | `POST /compositions/validate` | Authenticated | Validate dependencies, conflicts & circular deps | `422` on errors |
| Compositions | `POST /compositions/compatibility-check` | Authenticated | Pairwise application/feature compatibility check | `422` on conflicts |
| Templates | `GET /templates` | Authenticated | List all CFIPRE templates with on-disk status | `401` |
| Templates | `POST /templates/resolve` | Authenticated | Resolve template bindings for composition | `422` |
| Templates | `POST /templates/validate` | Authenticated | Verify template artifact presence on disk | `400`, `422` |
| Readiness | `POST /readiness/evaluate` | Authenticated | Run multi-dimension readiness + freshness check | `422` if blocked |
| Readiness | `GET /readiness/assessments/:assessmentId` | Authenticated | Retrieve stored readiness assessment | `404 ASSESSMENT_NOT_FOUND` |
| Readiness | `GET /readiness/blockers` | Authenticated | List all active readiness blockers | `401` |
| Readiness | `GET /readiness/evidence/:assessmentId` | Authenticated | Retrieve evidence checks & SHA-256 hashes | `404 ASSESSMENT_NOT_FOUND` |
| Provisioning | `POST /provisioning/requests` | Authenticated (tenant derived from session) | Create request & initial readiness assessment | `400 INVALID_INPUT` |
| Provisioning | `GET /provisioning/requests/:requestId` | Authenticated (tenant-isolated) | Get request & contract versions | `403 FORBIDDEN`, `404` |
| Provisioning | `POST /provisioning/requests/:requestId/plan` | Authenticated | Generate immutable SHA-256 contract + IIAPE profile | `422 READINESS_BLOCKED` |
| Provisioning | `GET /provisioning/requests/:requestId/plan` | Authenticated | Fetch latest & historical contract versions | `404 CONTRACT_NOT_FOUND` |
| Provisioning | `POST /provisioning/requests/:requestId/submit` | Authenticated | Verify contract hash, PIAM (if privileged) & activation gates | `403 PIAM_APPROVAL_REQUIRED`, `409 CONTRACT_HASH_MISMATCH`, `422` |
| Provisioning | `GET /provisioning/runs/:runId` | Authenticated | Inspect provisioning run steps & state | `404 RUN_NOT_FOUND` |
| Provisioning | `POST /provisioning/runs/:runId/reconcile` | Authenticated | Re-evaluate activation gates with refreshed evidence | `404`, `422` |
| Scripts | `GET /scripts`, `GET /scripts/:scriptId` | **Platform Admin (`super_admin`) ONLY** | Inspect allowlisted scripts & SHA-256 checksums | `403 PLATFORM_ADMIN_REQUIRED` |
| Scripts | `POST /scripts/:scriptId/validate`, `/plan`, `/execute` | **Platform Admin (`super_admin`) ONLY** | Validate, plan, or run allowlisted script with verification | `400`, `403`, `409 SCRIPT_CHECKSUM_MISMATCH` |
| Scripts | `GET /scripts/executions/:executionId`, `POST .../reconcile` | **Platform Admin (`super_admin`) ONLY** | Inspect redacted output or reconcile ambiguous run | `403`, `404` |
| Migrations | `GET /migrations/status`, `POST /migrations/plan`, `/validate`, `/dry-run`, `/execute` | **Platform Admin (`super_admin`) ONLY** | Inspect, plan, dry-run, or apply SQL via `server/db/migrations.ts` | `403`, `409 MIGRATION_CHECKSUM_MISMATCH`, `503 DATABASE_UNAVAILABLE` |
| Migrations | `GET /migrations/executions/:executionId`, `POST .../reconcile` | **Platform Admin (`super_admin`) ONLY** | Inspect or safely reconcile migration execution | `403`, `404`, `503` |
