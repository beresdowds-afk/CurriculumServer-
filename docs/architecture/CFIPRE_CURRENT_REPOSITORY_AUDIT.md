# CFIPRE Current Repository Audit

## 1. Repository Baseline & Environment Disclosure
- **Repository**: `beresdowds-afk/CurriculumServer-`
- **Target Branch Specification**: `feature/cfipre-unified-provisioning-intelligence`
- **Environment Disclosure**: The execution workspace (`/app/applet`) does not contain a `.git` metadata directory; therefore no git commit SHA, branch checkout, or pull request URL is fabricated. All file-level inventory below reflects direct inspection of the live workspace.

## 2. Existing Authoritative Engines Consolidated (Not Duplicated)
| Engine / Module | Path | Role Consolidated by CFIPRE |
|---|---|---|
| Canonical School Feature Catalog | `src/data/canonicalSchoolFeatureCatalog.ts` | Authoritative F0 + F1–F15 definitions (16 active canonical identities), 4 independent F15 child capabilities, 5 suites, 10 shared services, retired legacy consolidation map, entitlement & evidence evaluators |
| Provisioning Composition Engine | `src/data/provisioningCompositionEngine.ts` | 4-model composition (A/B/C/D), independent F15 child capability selection/readiness, legacy alias compatibility & entitlement enforcement |
| Provisioning Readiness Engine | `server/features/provisioningReadinessEngine.ts` | Dependency graph, on-disk verification & independent F15 child capability readiness evaluation |
| Provisioning Orchestrator | `server/features/provisioningOrchestrator.ts` | Durable feature provisioning run lifecycle |
| IIAPE Architecture Engine | `src/services/iiapEngineService.ts` | Workload-to-deployment-target recommendation & project creation validation |
| PIAM Verification Adapter | `server/piamVerificationAdapter.ts` | Independent human approval verification bound to contract hash |
| PostgreSQL Migration Engine | `server/db/migrations.ts`, `server/db/migrate.ts` | Sole versioned SQL migration discovery, advisory lock, checksum & execution engine |
| Central IAM Ownership Registry | `server/authorization/centralOwnershipService.ts`, `centralOwnershipAssertionService.ts` | Authoritative school ownership records & short-lived signed ownership assertions |
| SIRAT Auth Service | `server/authorization/siratAuthService.ts` | Mandatory F0 school-instance local auth, RBAC, MFA, and session rotation |
| CF-HR Service | `server/hr/hrManagementService.ts` | Strictly school-local HR suite (migration 053, 25 Forced-RLS tables) |

## 3. Identified Gaps & Remediations Implemented
1. **Migration Env-Var Mismatch**: `server/db/migrate.ts` preferred `MIGRATION_DATABASE_URL`, whereas `scripts/run-migrations.sh` required `DATABASE_URL`. Remediated via unified `resolveMigrationDatabaseTarget` (`MIGRATION_DATABASE_URL` > `DATABASE_URL`) and updated `scripts/run-migrations.sh` with `--dry-run`.
2. **Tenant DB Script Semantics**: `scripts/provision-tenant-db.sh` previously appeared to provision a tenant DB while actually executing global migrations + Forced-RLS verification. Clarified explicitly as Shared-Database Schema Readiness & Forced-RLS Verification with `--dry-run` and `MIGRATION_DATABASE_URL` precedence.
3. **Single Authoritative F0–F15 Canonical Architecture**: Fully reconciled `packages/shared-types/src/canonicalSchoolFeatureArchitecture.ts`, `packages/shared-types/src/cfipre.ts`, `src/data/canonicalSchoolFeatureCatalog.ts`, `src/data/bundleArchitectureData.ts`, `src/data/provisioningCompositionEngine.ts`, and CFIPRE onto one F0–F15 inventory (`F15 = campus_logistics` with 4 independently selectable, configurable, entitled, and readiness-evaluable child capabilities all disabled by default; historical F15/F16/F17 identifiers retired to compatibility aliases only).
4. **Controlled Shell Script Execution**: Added explicit allowlist registry, live SHA-256 verification, typed argument validation, shell-injection/path-traversal prevention, secret redaction, timeout, reconciliation, and independent post-execution resource verification.

## 4. External Blockers & Honest Production Readiness Disclosure
- **Live PostgreSQL & Cloud SQL**: Not connected in the local sandbox (`17` live-Postgres integration tests skip cleanly when `TEST_DATABASE_URL` is absent).
- **Live PIAM Verifier**: Defaults to `UnavailablePiamVerificationAdapter` (fail-closed) until production PIAM endpoint credentials are provisioned.
- **Live GCP / Cloud Run / GCS / Domain TLS**: Never mutated during CI or automated tests. Production readiness requires live staging/production verification evidence against real infrastructure.
