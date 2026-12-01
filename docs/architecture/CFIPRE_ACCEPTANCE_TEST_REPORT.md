# CFIPRE Acceptance Test Report

## 1. Automated Suite Execution (`server/cfipre/cfipreAcceptance.test.ts`)
- **Framework**: Node.js built-in test runner via `npx tsx --test server/cfipre/cfipreAcceptance.test.ts`
- **Coverage**: All **76 required Part 17 Given/When/Then acceptance criteria** organized into 29 automated test cases (plus `/api/v1/cfipre/*` HTTP RBAC tests).

| Part 17 Category | Scenarios Covered | Result |
|---|---|---|
| Composition & 15-Feature Intelligence | #1–#13 (F0 auto-inject, multi-app, app suites, feature suites, individual, NL discovery, dedupe, transitive deps, cycle detection, conflicts, legacy aliases, F1–F17 map, F15 Campus Logistics independence) | **PASS** |
| Readiness & Evidence Freshness | #14–#22 (unregistered feature, unavailable dep, missing template, missing migration, checksum mismatch, missing API, stale evidence, unavailable shared service, partial ready subset) | **PASS** |
| Authentication & Central Ownership | #23–#31 (F0 auto, SIRAT auth, cross-school isolation, expired/wrong-tenant/wrong-instance/revoked/missing ownership assertions, proprietor/principal/ICT authority gates) | **PASS** |
| CF-HR School-Local Boundaries | #32–#38 (independent provisioning, school-local DB/docs, zero central staff pool, no cross-school access, immutable history, SIRAT auth without Central IAM/CMAG auth dependency) | **PASS** |
| Shell Script Execution Engine | #39–#51 (unregistered script, modified checksum, invalid args, unapproved identity, unauthorized prod apply, zero-mutation dry-run, secret redaction, shell injection, path traversal, timeout, idempotent resume, reconciliation, independent resource verification) | **PASS** |
| Database Migrations Integration | #52–#65 (57-file discovery, duplicate rejection, checksum mismatch, ordering, concurrent advisory locking, failed recording, target resolution, `MIGRATION_DATABASE_URL` > `DATABASE_URL`, dry-run zero SQL, contract target matching, post-status, Forced RLS, safe reconciliation, `001–056` immutability) | **PASS** |
| Provisioning & Governance | #66–#76 (PIAM required for project creation, altered contract rejected, replayed approval rejected, autonomous ordinary features, idempotent resume, no duplicate resources, failed deployment inactive, auth/DB/storage/feature acceptance gates) | **PASS** |
| API Router RBAC | `/api/v1/cfipre/*` (401 unauth, 200 school feature discovery, 403 school access to `/scripts` and `/migrations`, 200 platform admin access) | **PASS** |

## 2. Skipped / Unavailable Live Dependencies (Disclosed Honestly)
- Live PostgreSQL 16 integration tests (`17` tests in the existing repository suite) remain skipped in the sandbox because `TEST_DATABASE_URL` is not configured.
- Live GCP Cloud SQL / GCS / Cloud Run / PIAM endpoint tests were not executed against production cloud resources.
