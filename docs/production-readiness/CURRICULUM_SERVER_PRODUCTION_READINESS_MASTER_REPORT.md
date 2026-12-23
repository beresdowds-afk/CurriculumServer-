# Curriculum Server — Production Readiness Master Report

**Repository:** `beresdowds-afk/CurriculumServer-`  
**Authoritative Branch:** `main` *(Note: `.git` metadata is absent in the AI Studio workspace snapshot; branch/commit SHA must be confirmed from authoritative GitHub/Cloud Build source during live commissioning.)*  
**GCP Project:** `curious-subject-477114-e4` (Project Number: `797788066041`)  
**Primary Region:** `europe-west1`  
**Sole Execution Authority:** CS-IIME + PIAM + Shell Governance + Google Cloud Build  
**Repository Implementation Verdict:** **`REPOSITORY_IMPLEMENTATION_COMPLETE`**  
**Overall Production Readiness Verdict:** **`NOT_READY`** *(Live GCP commissioning, PostgreSQL 17 Cloud Build replay, SCME database ADR ratification, provisioning component runtime contracts, private connectivity probes, and 72-hour soak test remain outside AI Studio execution authority.)*

> **Strict Honesty & Non-Mutation Statement:** Zero live GCP mutations, IAM modifications, Cloud Run deployments, Cloud Build trigger submissions, Secret Manager changes, production migrations, or DNS updates were executed from this workspace.

---

## 1. Phase 0 — Authoritative Repository Baseline

Direct inspection of the workspace established the following ground-truth baseline prior to remediation:

| Domain | Baseline Status | Evidence |
| :--- | :---: | :--- |
| Sole Cloud Build CI/CD Authority (0 `.github/workflows` files) | `PASS_REPOSITORY_VERIFIED` | `scripts/governance/verify-cicd-authority.ts`, 15 files under `deploy/cloud-build/` |
| Application Cloud Run Manifests (`curriculum-server`, `curriculum-flow`, `unified-backend`, `curriculum-scme`) | `PASS_REPOSITORY_VERIFIED` | `deploy/cloud-run/*-service.yaml`; internal ingress preserved on `unified-backend` and `curriculum-scme` |
| Cloud Build Substitution Integrity (`server/csiime/cloudBuildSubmissionAdapter.ts`) | **Defect -> Remediated** | Allowlist existed, but 5 keys (`_OPERATION`, `_DB_PROVIDER`, `_ADOPT_BEFORE_CREATE_VERIFIED`, `_INFRASTRUCTURE_PLAN_SHA256`, `_CAPABILITY_ID`) lacked contract binding and caller substitutions were spread before overrides |
| Canonical Migration Registry (`packages/shared-types/src/canonicalMigrationRegistry.ts`) | **Defect -> Remediated** | 90 SQL files on disk (`001–090`) and 90 entries registered, but version constant retained stale `2026.12.20-m089` and stale `001–089` / `001–087` references |
| Shell Script Governance (`server/csiime/shellScriptGovernanceService.ts`) | **Hardened -> Remediated** | 18/18 SHA-256 baseline verified; closed concurrent single-use `approvalRef` TOCTOU window via synchronous atomic `CONSUMED` claim before async dispatch |
| CS-IIME Lifecycle, Discovery & Adopt-Before-Create | `PASS_REPOSITORY_VERIFIED` | `discoveryService.ts` (`INSPECTION_DENIED`/`UNKNOWN`), `executionPlanner.ts` (7-action classifier + internal-ingress guard), `gcpInfrastructureExecutionService.ts` |
| 14-Step Cloud Build Connectivity Suite | **Hardened -> Remediated** | Added explicit `BLOCKED_LIVE_AUTHORIZATION` / `PASS_REPOSITORY_MOCKED` classification and eliminated fabricated commit SHA fallback in live mode |
| Machine-Enforced Production Readiness Gate | **Newly Implemented** | `server/verification/productionReadinessGate.ts` (40 checks across 4 domains, non-bypassable, fail-closed) |
| Standalone `curriculum-scme` Database Architecture | `BLOCKED_ARCHITECTURE_DECISION` | Central DB confirmed Supabase; standalone `curriculum-scme` retains fail-closed Cloud SQL PG17 (`curriculum_scme`) enforcement across 6 files pending formal ADR |
| Provisioning Components (`provisioning-agent`, `project-factory`, `infrastructure-deployer`, `domain-manager`) & Cloud Workflows | `BLOCKED_PREREQUISITE` | Library services exist, but standalone containers/Cloud Run Jobs/Workflows await formal engineering contract sign-off |
| Live PostgreSQL 17 Replay (`001–090` + Forced RLS) | `BLOCKED_TOOLING` | `scripts/postgres-acceptance.ts` & `deploy/cloud-build/validation.cloudbuild.yaml` ready; Docker/`psql` unavailable in AI Studio container |
| Live GCP Commissioning, IAM, Private Networking, PIAM Handshake & 72-Hour Soak | `BLOCKED_LIVE_AUTHORIZATION` | Requires authorized operator execution in `curious-subject-477114-e4` (`europe-west1`) |

---

## 2. Phase 1–11 Remediation Summary

1. **Cloud Build 21-Key Substitution Contract Binding (`server/csiime/cloudBuildSubmissionAdapter.ts`):** Bound all 21 keys in `ALLOWED_GOVERNED_SUBSTITUTION_KEYS` (15 mandatory + 6 optional contract-bound) directly to authoritative `GovernedCloudBuildSubmissionInput` fields, rejecting unexpected keys, missing mandatory keys, unauthorized optional keys, unsafe syntax, and syntactically safe but semantically unauthorized overrides *before* any Cloud Build API call. Hardened `monitorBuild()` for `TIMEOUT`, `EXPIRED`, `CANCELLED`, `STATUS_UNKNOWN`, and transient API failures while guaranteeing `infrastructureVerified: false`.
2. **Migration Registry Reconciliation (`packages/shared-types/src/canonicalMigrationRegistry.ts` + dependent comments/harness):** Updated `CANONICAL_MIGRATION_REGISTRY_VERSION` to `2026.12.20-m090`, reconciled stale `001–089` / `001–087` references across `cfipre`, `fiveSuiteReadinessEvaluator`, and `live-gcp-acceptance-harness.ts` while leaving historical SQL migrations `001–090` (including checksum-sensitive `081`) completely unmodified.
3. **Atomic Single-Use Approval Consumption (`server/csiime/shellScriptGovernanceService.ts`):** Synchronously claims and transitions single-use mutating `approvalRef` records to `CONSUMED` before awaiting Cloud Build dispatch, preventing concurrent `Promise.all` replay races, and extended automated/service-account approver blocking.
4. **Connectivity Suite & Read-Only Operator Tooling:** Updated `cloudBuildConnectivitySuite.ts` (`readinessClassification: BLOCKED_LIVE_AUTHORIZATION` when unauthenticated), added `scripts/gcp-acceptance/verify-live-gcp-readonly.ts`, hardened `scripts/gcp-acceptance/verify-private-backend-connectivity.ts` (strict project/service/region binding, independent Cloud Run v2 API ingress inspection, OIDC claims/caller validation, `redirect: 'manual'`, strict service health identity), and updated `scripts/governance/evaluate-production-readiness-gate.ts`.
5. **Machine-Enforced Production Readiness Gate & Evidence Integrity Remediation:** Implemented `server/verification/readinessEvidenceContract.ts` and hardened `server/verification/productionReadinessGate.ts` and `server/scme/scmeCommissioningGate.ts` to eliminate caller-supplied string/boolean evidence bypasses, enforce a 5-stage cryptographically authenticated evidence pipeline with ledger correlation, separate `STRUCTURALLY_VALIDATED` checks from commit-bound `EXECUTION_VERIFIED` runs, enforce independently verifiable PIAM approval records with separation of duties, and map all 15 SCME controls explicitly to the 9 grouped documentation criteria. See `PRODUCTION_READINESS_EVIDENCE_INTEGRITY_REMEDIATION_REPORT.md`.

---

## 3. Infrastructure Readiness Summary (Repository vs Live)

| Service / Resource | Config in Repo | Config Validated | Live Inspected | Live Verified | Status |
| :--- | :---: | :---: | :---: | :---: | :--- |
| Artifact Registry (`curriculum-registry`) | Yes | Yes | No | No | `BLOCKED_LIVE_AUTHORIZATION` |
| Cloud Run: `curriculum-server` | Yes | Yes | No | No | `BLOCKED_LIVE_AUTHORIZATION` |
| Cloud Run: `curriculum-flow` | Yes | Yes | No | No | `BLOCKED_LIVE_AUTHORIZATION` |
| Cloud Run: `unified-backend` (`--ingress=internal`) | Yes | Yes | No | No | `BLOCKED_LIVE_AUTHORIZATION` |
| Cloud Run: `curriculum-scme` (`--ingress=internal`, gated closed) | Yes | Yes | No | No | `BLOCKED_ARCHITECTURE_DECISION` |
| Cloud Run: `curriculum-provisioning-agent` | Partial (lib only) | No | No | No | `BLOCKED_PREREQUISITE` |
| Cloud Run Jobs (`project-factory`, `infrastructure-deployer`, `domain-manager`) | Partial (lib only) | No | No | No | `BLOCKED_PREREQUISITE` |
| Cloud Workflows (`school-provisioning-orchestrator`) | No (0 YAML) | No | No | No | `BLOCKED_PREREQUISITE` |
| Central Supabase PostgreSQL 17 (`001–090`) | Yes | Yes (static) | No | No | `BLOCKED_TOOLING` / `BLOCKED_LIVE_AUTHORIZATION` |
| Secret Manager & Cloud KMS (`curriculum-control-plane-secret` installed, vault, audit signer) | Yes | Yes | No | No | `BLOCKED_LIVE_AUTHORIZATION` |
| Custom Domains (`curriculumserver.com.ng`, `curriculumflow.com.ng`) | Yes | Yes | No | No | `BLOCKED_LIVE_AUTHORIZATION` |

---

## 4. Authoritative Production Readiness Documentation Index

1. `CURRICULUM_SERVER_PRODUCTION_READINESS_MASTER_REPORT.md` (this report)
2. `PRODUCTION_READINESS_EVIDENCE_INTEGRITY_REMEDIATION_REPORT.md` (18-section evidence integrity remediation report)
3. `GCP_API_REQUIREMENTS_AND_ENABLEMENT_INVENTORY.md` + `gcp-api-inventory.json`
4. `GCP_INFRASTRUCTURE_DEPLOYMENT_PLAN.md` + `infrastructure-dependency-inventory.json`
5. `PRODUCTION_DEPLOYMENT_SEQUENCE.md`
6. `PRODUCTION_ACCEPTANCE_MATRIX.md` + `production-readiness-gate-result.json`
7. `LIVE_GCP_OPERATOR_HANDOVER.md`
8. `PRODUCTION_ROLLBACK_AND_RECOVERY_RUNBOOK.md`
9. `PRODUCTION_SECURITY_AND_IAM_MATRIX.md`
10. `POSTGRESQL_17_MIGRATION_ACCEPTANCE.md`
11. `SCME_PRODUCTION_COMMISSIONING_CHECKLIST.md`
12. `UNRESOLVED_ARCHITECTURE_DECISIONS.md`
13. `72_HOUR_PRODUCTION_SOAK_TEST_PLAN.md`
