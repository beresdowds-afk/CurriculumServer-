# SCME Production Commissioning Checklist

**Service:** `curriculum-scme` (Standalone Internal-Only Secrets & Cryptographic Management Engine)  
**Manifest:** `deploy/cloud-run/curriculum-scme-service.yaml` (`SCME_STANDALONE_MODE=true`, `run.googleapis.com/ingress: internal`, `--no-allow-unauthenticated`)  
**Runtime Identity:** `scme-runtime@curious-subject-477114-e4.iam.gserviceaccount.com`  
**Current Commissioning Status:** **`NOT_COMMISSIONED_BLOCKED`** (`_SCME_COMMISSIONING_APPROVED='false'`, `_EXECUTE_DEPLOY='false'` in `deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml`)

> **Control-Plane Secret Notice:** `curriculum-control-plane-secret` has previously been confirmed installed in Secret Manager; do NOT claim the secret itself is missing or generate replacement production secrets. Commissioning requires verifying IAM bindings, live version hydration, and authenticated end-to-end runtime operation.

---

## Mandatory 9-Gate Hard Deployment Checklist

`curriculum-scme` MUST remain deployment-blocked until EVERY gate below has independent live verification evidence:

| Gate # | Requirement | Verification Evidence Required | Current Status |
| :-: | :--- | :--- | :---: |
| 1 | **Database Architecture Ratified (`ADR-SCME-DB-001`)** | Signed Architecture Governance decision resolving Option A (Supabase SCME) vs Option B (ratified Cloud SQL `curriculum_scme` exception) | `BLOCKED_ARCHITECTURE_DECISION` |
| 2 | **Required Production Secrets Bound** | Confirmed live Secret Manager bindings for `curriculum-control-plane-secret`, `curriculum-scme-storage-vault-keys`, `curriculum-scme-storage-vault-active-key-id`, and ratified SCME DB URL secret | `BLOCKED_LIVE_AUTHORIZATION` |
| 3 | **Secret Manager Integration Verified Live** | `scme-runtime` successfully hydrates enabled secret versions on boot (`SCME_FAIL_FAST_ON_BOOT=true`) with zero plaintext log leakage | `BLOCKED_LIVE_AUTHORIZATION` |
| 4 | **Backend-to-SCME OIDC Authentication Verified** | `unified-backend` (`backend-runtime`) invokes `curriculum-scme` with Google OIDC ID token (`SCME_SERVICE_AUDIENCE`); unauthenticated and non-allowlisted callers rejected with 401/403 | `BLOCKED_LIVE_AUTHORIZATION` |
| 5 | **Cloud KMS & Vault Key Permissions Verified** | `scme-runtime` verified against `projects/curious-subject-477114-e4/locations/europe-west1/keyRings/curriculum-scme-ring/cryptoKeys/curriculum-scme-master-key`; key rotation & recovery drill tested | `BLOCKED_LIVE_AUTHORIZATION` |
| 6 | **Tenant Isolation & Durable Outbox PG17 Tests Pass** | Live PG17 execution of `scmeDurableOutbox.postgres.integration.test.ts` + cross-tenant access denial verified; school instances have zero direct access to central vault or other tenants | `BLOCKED_TOOLING` |
| 7 | **Independent PIAM Authorization Verified** | Live PIAM endpoint verifies privileged SCME secret/key operations with separation of duties and audit correlation | `BLOCKED_LIVE_AUTHORIZATION` |
| 8 | **Internal Ingress & Private Networking Verified** | Confirmed `run.googleapis.com/ingress: internal`, zero public reachability, successful authenticated private probe to `/readyz` and `/api/v1/scme/health` | `BLOCKED_LIVE_AUTHORIZATION` |
| 9 | **Human Commissioning Approval Recorded** | Explicit human approval recorded in PIAM + CS-IIME execution ledger before setting `_SCME_COMMISSIONING_APPROVED=true` and `_EXECUTE_DEPLOY=true` | `BLOCKED_LIVE_AUTHORIZATION` |
