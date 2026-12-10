# GCP Live Acceptance Plan

> **Repository**: `beresdowds-afk/CurriculumServer-`  
> **GCP Project**: `curious-subject-477114-e4` (Project Number `797788066041`) | **Region**: `europe-west1`  
> **Current Overall Live GCP Status**: `NOT EXECUTED` (`BLOCKED BY BILLING`)

---

## 1. Purpose & Honest Readiness Boundary

This plan governs the controlled transition from **software-only engineering preparation** to **live Google Cloud Platform provisioning and production acceptance** once billing access is restored on GCP project `curious-subject-477114-e4`.

No live GCP mutations, API enablements, IAM policy modifications, Cloud SQL instances, Cloud Run deployments, or live DR restores have been performed during engineering preparation.

### Three-Level Verification Architecture

| Verification Level | Scope | Executable Without GCP Billing? | Current Status |
|---|---|---|---|
| **Level 1 — Unit & Contract Tests** | Schema validation, 14 CS-IIME capability contracts, IAM matrix invariants, DR validation, connection budget math | Yes | `IMPLEMENTED AND LOCALLY VERIFIED` |
| **Level 2 — Local Integration & Simulation** | Governed CS-IIME coordinator with fake HTTP/durable ledger, 3-replica CS-TAME distributed simulation, 7-service Cloud SQL saturation/failover simulation, isolated DR reconciliation | Yes | `IMPLEMENTED AND INTEGRATION TESTED` |
| **Level 3 — Live GCP Acceptance (`L3-GATE-01`..`L3-GATE-07`)** | Real GCP project/billing, real Cloud SQL/Cloud Run/VPC/IAM mutations with independent read-back, PostgreSQL 16 live migration/RLS acceptance, multi-replica Cloud Run CS-TAME drill, live isolated PITR drill | **No — Requires Restored Billing & Operator Authorization** | `NOT EXECUTED` (`BLOCKED BY BILLING`) |

---

## 2. Safety Guards on Live Acceptance Harness

The Level 3 acceptance harness lives at `scripts/gcp-acceptance/live-gcp-acceptance-harness.ts` (`npm run test:gcp:live-plan`).

It enforces a hard dual-flag safety lock:
- `GCP_BILLING_RESTORED_VERIFIED=true` — explicitly confirms GCP billing is active on `curious-subject-477114-e4`.
- `GCP_LIVE_ACCEPTANCE_AUTHORIZED=true` — explicitly confirms change-control & PIAM operator authorization.

When either flag is absent or false, the harness emits `NOT_EXECUTED_BLOCKED_BY_BILLING_OR_AUTHORIZATION` and exits cleanly with **zero outbound network or GCP API calls**.

---

## 3. Ordered Execution Sequence (Post-Billing Restoration)

Execute the seven Level 3 gates strictly in order. **Abort immediately** if any gate fails an independent verification criterion.

| Order | Gate ID | Blocker(s) | Objective | Human PIAM Required? | Independent Verification Gate |
|---|---|---|---|---|---|
| 1 | `L3-GATE-01` | `CS-PROD-02` | Project identity (`797788066041`), billing enablement, and required API activation | Yes | `gcloud projects describe`, `gcloud billing projects describe`, `gcloud services list --enabled` |
| 2 | `L3-GATE-07` | `CS-PROD-03`, `IAM` | Verify preserved service accounts, WIF bindings, zero `roles/owner`/`roles/editor`, zero static keys, live IdP OIDC JWKS & external PIAM endpoint | No (audit) / Yes (IAM bind) | `gcloud projects get-iam-policy`, `GET /api/v1/agent/ready` (`mfaVerifier=oidc_jwt_configured`, `piam=http_configured`) |
| 3 | `L3-GATE-02` | `CS-PROD-02` | Execute CS-IIME Path B provisioning for Cloud SQL, VPC connector, Secret Manager, Artifact Registry, Cloud Run services, and domain mappings | Yes | Independent `GET` read-back on every created/updated resource + durable PostgreSQL ledger state `VERIFIED` + audit chain valid |
| 4 | `L3-GATE-03` | `CS-PROD-05` | Apply clean PostgreSQL 16 migrations (`001`–`064`) & execute live restricted-role RLS acceptance | No | `npm run db:migrate`, `npm run db:migrate:status`, `npm run test:postgres:acceptance` (forged GUC rejected, `FORCE RLS` enforced) |
| 5 | `L3-GATE-05` | `CS-PROD-09` | Confirm live Cloud SQL `max_connections` & `superuser_reserved_connections`, verify Cloud Run `max-instances` & `PG_POOL_MAX`, run saturation & leak check | No | `SHOW max_connections`, Cloud Run service annotations match `CLOUD_SQL_CONNECTION_BUDGET.md`, zero leaked `idle_in_transaction` in `pg_stat_activity` |
| 6 | `L3-GATE-04` | `CS-PROD-08` | Multi-replica Cloud Run (≥ 3 live instances) CS-TAME distributed lease, crash-reap, noisy-neighbour, and coordinator-outage drill | No | Cloud Logging proves ≥ 3 replicas active, zero duplicate exclusive executions, stale lease reaped within TTL, well-behaved tenant SLO intact |
| 7 | `L3-GATE-06` | `CS-PROD-10` | Live isolated Cloud SQL backup & PITR clone drill into `curriculum-postgres-dr-verify` (NEVER primary) + post-recovery DB/RLS/audit-chain check + teardown | Yes | Automated backups & PITR verified enabled, measured RPO/RTO recorded, clone passes migration/RLS/audit-chain checks, temporary clone deleted & read-back verified |

---

## 4. Abort, Rollback & Incident Controls

- **Zero Unverified Success**: Any HTTP `200`/`201` mutation whose independent `GET` read-back fails or shows configuration drift MUST be treated as `VERIFICATION_FAILED` and halt downstream gates.
- **No In-Place Destructive Recovery**: `L3-GATE-06` MUST exclusively target an isolated clone (`curriculum-postgres-dr-verify`). Any attempt to target `curriculum-postgres-primary` is blocked in software and prohibited operationally.
- **No Broad IAM Workarounds**: If an operation encounters `PERMISSION_DENIED`, do NOT grant `roles/owner` or `roles/editor`. Reconcile the exact missing least-privilege permission in `server/csiime/iamSpecificationRegistry.ts` and `docs/infrastructure/IAM_PERMISSION_MATRIX.md` first.
- **Audit Preservation**: Export durable `csiime_execution_ledger` rows, audit-chain verification hashes, and `gcloud` JSON read-back snapshots for every gate as immutable release evidence.

---

## 5. Pre-Execution Checklist (Verify Before Running Level 3)

- [ ] GCP billing account active and linked to `curious-subject-477114-e4` (`797788066041`).
- [ ] All Level 1 and Level 2 automated tests (`npm test`, `npm run build:all`, `npm run lint`) pass on the exact release commit SHA.
- [ ] External PIAM webhook (`PIAM_VERIFICATION_URL`) and IdP OIDC JWKS (`PRIVILEGED_MFA_OIDC_JWKS_URL`) endpoints reachable from `europe-west1`.
- [ ] GitHub Actions Workload Identity Federation (WIF) verified for `curriculum-ci-deployer` with zero static JSON keys.
- [ ] Change-control ticket approved with dual-control Platform Admin MFA + PIAM approvers on standby.
