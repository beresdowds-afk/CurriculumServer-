# SCME Commissioning Readiness Reconciliation

**Service:** `curriculum-scme` (Sovereign Credential & Messaging Engine)  
**Canonical Database Topology:** Dedicated Google Cloud SQL PostgreSQL 17 instance `curriculum-scme-postgres`, database `curriculum_scme`, `private_ip_only`, isolated from central Supabase PostgreSQL, standalone school databases, and EastForte.  
**Commissioning Gate:** `server/scme/scmeCommissioningGate.ts` (15-point fail-closed gate)  
**Pipeline:** `deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml` (`_SCME_COMMISSIONING_APPROVED: 'false'`, `_EXECUTE_DEPLOY: 'false'`)  
**Overall SCME Status:** `NOT_COMMISSIONED_BLOCKED` (**SCME COMMISSIONING REQUIRED**)

---

## 1. Topology Contradiction Reconciled

Previously, `server/scme/scmeCommissioningGate.ts` described SCME as targeting an `"existing shared Cloud SQL core"` and referenced stale migration range `001–090`, contradicting:
- `deploy/cloud-run/curriculum-scme-service.yaml`
- `deploy/cloud-build/provision-scme-cloud-sql.cloudbuild.yaml`
- `deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml`

All three manifests mandate the **dedicated** Cloud SQL PG17 instance `curriculum-scme-postgres` (`curriculum_scme` DB, `private_ip_only`).

### Reconciliation Applied
- Added `SCME_CANONICAL_DATABASE_TOPOLOGY` constant in `server/scme/scmeCommissioningGate.ts` explicitly declaring `dedicatedInstanceName: 'curriculum-scme-postgres'`, `databaseName: 'curriculum_scme'`, `engine: 'POSTGRES_17'`, `networkMode: 'private_ip_only'`, and `sharedWithCentralSupabaseDb: false` / `sharedWithSchoolInstances: false` / `sharedWithEastForte: false`.
- Updated `GROUP_01`, `GROUP_05` (`001–108`), `GATE_01`, and `GATE_12` descriptions/remediation wording to match the dedicated instance architecture.
- Preserved backward-compatible control IDs (`GATE_01_DEDICATED_CLOUD_SQL_DB_ON_EXISTING_SHARED_CORE`, `GATE_12_SHARED_CORE_CONNECTION_POOL_BUDGET`) so existing signed-evidence schemas and adversarial tests remain compatible.

---

## 2. 15-Control Commissioning Checklist

| Control ID | Group | Kind | Status | Evidence / Blocker |
|---|---|---|---|---|
| `GATE_01_DEDICATED_CLOUD_SQL_DB_ON_EXISTING_SHARED_CORE` *(legacy ID)* | `GROUP_01` | Live Authenticated | `BLOCKED` | No signed live inspection evidence for `curriculum_scme` on `curriculum-scme-postgres` |
| `GATE_02_DEDICATED_NON_OWNER_SCME_ROLE` | `GROUP_02` | Live Authenticated | `BLOCKED` | No signed privilege inspection proving non-owner `scme_runtime_user` |
| `GATE_03_ZERO_SUPABASE_FALLBACK` | `GROUP_02` | Static Repository | `PASS` | `STRUCTURALLY_VALIDATED` — zero Supabase fallback in `apps/scme/server.ts` |
| `GATE_04_STANDALONE_SCHOOL_DB_SEPARATION_GUARD` | `GROUP_01` | Static Repository | `PASS` | `STRUCTURALLY_VALIDATED` — `assertNotReservedScmeDatabaseResource` verified |
| `GATE_05_DEDICATED_SECRET_MANAGER_DB_SECRETS` | `GROUP_03` | Live Authenticated | `BLOCKED` | No signed live consumption evidence for `curriculum-scme-postgres-runtime-url` |
| `GATE_06_SCME_VAULT_AND_CONTROL_PLANE_SECRETS` | `GROUP_03` | Live Authenticated | `BLOCKED` | No signed live consumption evidence for `curriculum-control-plane-secret` & vault secrets |
| `GATE_07_CLOUD_KMS_KEY_AND_RUNTIME_IAM` | `GROUP_04` | Live Authenticated | `BLOCKED` | No signed KMS key / `scme-runtime` IAM evidence |
| `GATE_08_SCME_SCHEMA_MIGRATIONS_APPLIED` | `GROUP_05` | Live Authenticated | `BLOCKED` | No signed migration completion evidence on `curriculum_scme` |
| `GATE_09_INTERNAL_INGRESS_AND_ZERO_PUBLIC_IAM` | `GROUP_06` | Live Authenticated | `BLOCKED` | No signed Cloud Run internal ingress / zero `allUsers` inspection |
| `GATE_10_OIDC_INVOKER_BINDING_BACKEND_ONLY` | `GROUP_07` | Live Authenticated | `BLOCKED` | No signed `backend-runtime` OIDC invoker-only binding evidence |
| `GATE_11_PIAM_AND_AUDIT_SEPARATION_OF_DUTIES` | `GROUP_08` | Static Repository | `PASS` | `STRUCTURALLY_VALIDATED` — PIAM middleware & audit signing SoD bound |
| `GATE_12_SHARED_CORE_CONNECTION_POOL_BUDGET` *(legacy ID)* | `GROUP_01` | Static Repository | `PASS` | `STRUCTURALLY_VALIDATED` — `PG_POOL_MAX <= 3`, `maxScale <= 6`, total `<= 18` |
| `GATE_13_TENANT_CREDENTIAL_ISOLATION_TESTS_PASSED` | `GROUP_08` | Live Authenticated | `BLOCKED` | No signed live cross-tenant credential isolation test execution evidence |
| `GATE_14_SAFE_READYZ_AND_GRACEFUL_SHUTDOWN` | `GROUP_08` | Static Repository | `PASS` | `STRUCTURALLY_VALIDATED` — `/readyz`, `SIGTERM`, `SCME_SHUTTING_DOWN` present |
| `GATE_15_EXPLICIT_HUMAN_COMMISSIONING_APPROVAL` | `GROUP_09` | PIAM Approval | `BLOCKED` | No cryptographically verified `ScmePiamApprovalRecord` (`issuer === 'PIAM'`, SoD) |

**Summary:** `5/15` static repository checks `PASS` (`STRUCTURALLY_VALIDATED`); `10/15` live/PIAM controls `BLOCKED` (`NOT VERIFIED`). Setting `_SCME_COMMISSIONING_APPROVED=true` or passing a bare approval string (`CAB-SCME-...`) is rejected by `scmeCommissioningGate.ts`.
