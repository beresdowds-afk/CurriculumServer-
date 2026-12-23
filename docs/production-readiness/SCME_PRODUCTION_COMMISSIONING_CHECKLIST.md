# SCME Production Commissioning Checklist (Authoritative 15-to-9 Control Mapping)

**Service:** `curriculum-scme` (Standalone Sensitive Credential Management Engine)  
**GCP Project:** `curious-subject-477114-e4` (Project Number: `797788066041`)  
**Primary Region:** `europe-west1`  
**Machine-Enforced Evaluator:** `server/scme/scmeCommissioningGate.ts` (`evaluateScmeCommissioningGate`)  
**Cloud Build Deploy Pipeline:** `deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml`  
**Current Commissioning Status:** **`NOT_COMMISSIONED_BLOCKED`**  
**Current Deployment Authorization Status:** **`NOT_AUTHORIZED`** (`_SCME_COMMISSIONING_APPROVED: 'false'`, `_EXECUTE_DEPLOY: 'false'`)

> **Zero-Trust Commissioning Invariant:** Caller-supplied booleans (`liveEvidence.*`, `SCME_COMMISSIONING_APPROVED=true`, `_EXECUTE_DEPLOY=true`) and bare approval reference strings (`humanApprovalRef`) NEVER satisfy any commissioning control. Every live control requires cryptographically authenticated, trusted-source-retrieved, ledger-correlated evidence, and `GATE_15` requires an independently retrievable, cryptographically signed PIAM approval record enforcing separation of duties (`approver !== requester`).
>
> **Secret Manager Clarification:** `curriculum-control-plane-secret` is **installed** in Google Cloud Secret Manager. Live runtime consumption by the `scme-runtime` service account remains `UNVERIFIED` from this sandbox. Any `PERMISSION_DENIED` result during evidence inspection is classified strictly as an **access limitation (`BLOCKED`)** — NEVER as proof that the secret or resource is absent.

---

## 1. Commissioning Lifecycle Stages (9 Distinct Stages)

Commissioning never collapses configuration presence into live verification or deployment authorization:

1. `DECLARED` — Control requirement declared in architecture/checklist.
2. `CONFIG_PRESENT` — Repository manifests, code guards, and pipeline defaults exist and are structurally validated (`STRUCTURALLY_VALIDATED`).
3. `CONFIG_INDEPENDENTLY_INSPECTED` — Live GCP resource configuration inspected read-only via GCP APIs.
4. `AUTH_TESTED` — Authentication & authorization (OIDC caller binding, IAM least privilege, PIAM handshake) tested live.
5. `OPERATIONAL_BEHAVIOR_TESTED` — Live operational behavior (migrations, Secret Manager runtime consumption, KMS crypto, tenant credential isolation) tested.
6. `EVIDENCE_AUTHENTICATED` — Cryptographically signed evidence retrieved from trusted source and correlated to durable execution ledger.
7. `PIAM_APPROVAL_VERIFIED` — Authoritative PIAM approval record retrieved, signature-verified, active, unexpired, non-revoked, SoD-compliant, and correlated to the evidence bundle SHA-256.
8. `COMMISSIONING_APPROVED` — All 15 controls verified and PIAM commissioning approval satisfied (`COMMISSIONING_APPROVED_AND_VERIFIED`).
9. `DEPLOYMENT_SEPARATELY_AUTHORIZED` — Separate deployment authorization granted before `_EXECUTE_DEPLOY` may be set in Cloud Build.

---

## 2. Authoritative 15-to-9 Control Mapping Matrix

Every source control (`GATE_01`–`GATE_15`) in `server/scme/scmeCommissioningGate.ts` maps explicitly to one of the 9 grouped documentation criteria (`GROUP_01`–`GROUP_09`):

| Group ID | Documentation Criterion | Mapped Source Control(s) | Verification Kind | Required Evidence | Trusted Verification Source | PIAM Approval Required | Current Status |
| :--- | :--- | :--- | :--- | :--- | :--- | :---: | :---: |
| **`GROUP_01`** | Dedicated Database Topology, Isolation Guard & Pool Budget | `GATE_01_DEDICATED_CLOUD_SQL_DB_ON_EXISTING_SHARED_CORE` | Live Authenticated | Signed Cloud SQL DB inspection for `curriculum_scme` + ADR ratification | GCP Cloud SQL Admin API via Cloud Build / CS-IIME verifier | No (ADR in `GOV-01`) | `UNVERIFIED` |
| **`GROUP_01`** | Dedicated Database Topology, Isolation Guard & Pool Budget | `GATE_04_STANDALONE_SCHOOL_DB_SEPARATION_GUARD` | Static Repository | `assertNotReservedScmeDatabaseResource` blocks school-tenant collisions | Repository static validator | No | `STRUCTURALLY_VALIDATED` |
| **`GROUP_01`** | Dedicated Database Topology, Isolation Guard & Pool Budget | `GATE_12_SHARED_CORE_CONNECTION_POOL_BUDGET` | Static Repository | `PG_POOL_MAX <= 3` & `maxScale <= 6` (total `<= 18`) in `curriculum-scme-service.yaml` | Repository static validator | No | `STRUCTURALLY_VALIDATED` |
| **`GROUP_02`** | Dedicated Non-Owner Database Role & Zero Legacy Fallback | `GATE_02_DEDICATED_NON_OWNER_SCME_ROLE` | Live Authenticated | Signed PostgreSQL role inspection proving non-owner `scme_runtime_user` | Cloud Build / CS-IIME DB verifier | No | `UNVERIFIED` |
| **`GROUP_02`** | Dedicated Non-Owner Database Role & Zero Legacy Fallback | `GATE_03_ZERO_SUPABASE_FALLBACK` | Static Repository | Zero `@supabase/supabase-js` or `SUPABASE_SERVICE_ROLE_KEY` in `apps/scme/server.ts` | Repository static validator | No | `STRUCTURALLY_VALIDATED` |
| **`GROUP_03`** | Secret Manager Binding & Control-Plane Secret Runtime Consumption | `GATE_05_DEDICATED_SECRET_MANAGER_DB_SECRETS` | Live Authenticated | Signed Secret Manager binding & runtime access evidence for `curriculum-scme-postgres-runtime-url` | GCP Secret Manager API via Cloud Build / SCME verifier | No | `UNVERIFIED` |
| **`GROUP_03`** | Secret Manager Binding & Control-Plane Secret Runtime Consumption | `GATE_06_SCME_VAULT_AND_CONTROL_PLANE_SECRETS` | Live Authenticated | Signed runtime consumption evidence for installed `curriculum-control-plane-secret` & SCME vault secrets (zero plaintext exposure) | GCP Secret Manager API & SCME runtime verifier | No | `UNVERIFIED` |
| **`GROUP_04`** | Cloud KMS Envelope Key & Least-Privilege Runtime IAM | `GATE_07_CLOUD_KMS_KEY_AND_RUNTIME_IAM` | Live Authenticated | Signed Cloud KMS key ring, active cryptoKeyVersion & encrypt/decrypt-only IAM check | GCP Cloud KMS API via Cloud Build / SCME verifier | No | `UNVERIFIED` |
| **`GROUP_05`** | SCME Schema Migrations Applied & Verified | `GATE_08_SCME_SCHEMA_MIGRATIONS_APPLIED` | Live Authenticated | Signed SCME schema migration job execution log against `curriculum_scme` (canonical `001–090` untouched) | Cloud Build / CS-IIME DB verifier | No | `UNVERIFIED` |
| **`GROUP_06`** | Internal-Only Cloud Run Ingress & Zero Public IAM | `GATE_09_INTERNAL_INGRESS_AND_ZERO_PUBLIC_IAM` | Live Authenticated | Signed Cloud Run v2 API ingress check (`INGRESS_TRAFFIC_INTERNAL_ONLY`) & zero `allUsers`/`allAuthenticatedUsers` IAM | GCP Cloud Run v2 API & Private Connectivity Verifier | No | `UNVERIFIED` |
| **`GROUP_07`** | Backend-to-SCME OIDC Invoker Binding & Authenticated Call Verification | `GATE_10_OIDC_INVOKER_BINDING_BACKEND_ONLY` | Live Authenticated | Signed Cloud Run IAM invoker allowlist (`backend-runtime` only) & live authenticated OIDC call test | GCP Cloud Run IAM & Private Connectivity Verifier | No | `UNVERIFIED` |
| **`GROUP_08`** | Tenant Isolation, Safe Readiness & PIAM Audit Separation of Duties | `GATE_11_PIAM_AND_AUDIT_SEPARATION_OF_DUTIES` | Static Repository | PIAM authz middleware & fail-closed startup guard in `apps/scme/server.ts` | Repository static validator | No | `STRUCTURALLY_VALIDATED` |
| **`GROUP_08`** | Tenant Isolation, Safe Readiness & PIAM Audit Separation of Duties | `GATE_13_TENANT_CREDENTIAL_ISOLATION_TESTS_PASSED` | Live Authenticated | Signed live tenant credential isolation verification run | Cloud Build / SCME Verifier | No | `UNVERIFIED` |
| **`GROUP_08`** | Tenant Isolation, Safe Readiness & PIAM Audit Separation of Duties | `GATE_14_SAFE_READYZ_AND_GRACEFUL_SHUTDOWN` | Static Repository | Safe `/readyz` (zero secrets) & `SIGTERM` graceful drain in `apps/scme/server.ts` | Repository static validator | No | `STRUCTURALLY_VALIDATED` |
| **`GROUP_09`** | Independently Verified PIAM Commissioning Approval & Deployment Guard | `GATE_15_EXPLICIT_HUMAN_COMMISSIONING_APPROVAL` | PIAM Approval | Signed, active, unexpired, non-revoked PIAM record (`operation=scme.commissioning.approve`, `target=curriculum-scme`, `approver!=requester`, `evidenceBundleSha256` match) | PIAM Authoritative Approval Registry | **YES (Mandatory)** | `BLOCKED` |

---

## 3. Hard Guardrails Preserved

- `deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml` MUST retain `_SCME_COMMISSIONING_APPROVED: 'false'` and `_EXECUTE_DEPLOY: 'false'`.
- Any attempt to pass `SCME_COMMISSIONING_APPROVED=true`, `_SCME_COMMISSIONING_APPROVED=true`, `_EXECUTE_DEPLOY=true`, untrusted boolean `liveEvidence.*`, or bare `humanApprovalRef` strings triggers explicit security violations and fails closed to `NOT_COMMISSIONED_BLOCKED`.
- `curriculum-scme` remains **NOT COMMISSIONED** and **NOT DEPLOYED**.
