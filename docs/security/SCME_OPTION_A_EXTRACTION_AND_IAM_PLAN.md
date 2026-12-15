# Curriculum Server — Option A SCME Standalone Extraction, Secret Manager Matrix & IAM Change Plan

- **Target Service**: `curriculum-scme` (Internal-only Cloud Run microservice, `run.googleapis.com/ingress: internal`)
- **GCP Project**: `curious-subject-477114-e4` (`797788066041`, `europe-west1`)
- **Canonical Artifact Registry**: `europe-west1-docker.pkg.dev/curious-subject-477114-e4/curriculum-registry/curriculum-scme`
- **Database Provider**: **Supabase PostgreSQL ONLY** (`DATABASE_PROVIDER=supabase_postgres`, `DATABASE_POOL_MODE=supavisor_transaction`, `PGSSLMODE=verify-full`, `PG_POOL_MAX=3`, non-owner `curriculum_runtime` via `curriculum-postgres-runtime-url`). Zero Cloud SQL connectors or dependencies.
- **Live Infrastructure Status**: **NO LIVE GCP IAM, SECRET MANAGER, KMS, OR CLOUD RUN CHANGES HAVE BEEN EXECUTED.** All IAM changes below are a human-approval change plan only.

---

## 1. Architecture & Trust Boundary (Option A)

```text
curriculum-server / curriculum-flow (external frontends)
        │  HTTPS + Human Platform Admin Session / Central IAM JWT
        ▼
unified-backend (`backend-runtime@...`)  [Public `/api/v1/scme/*` gateway]
        │  1. Enforces granular platform RBAC BEFORE proxying
        │  2. Acquires Google OIDC ID token (`X-Serverless-Authorization`, aud=SCME_SERVICE_AUDIENCE)
        │  3. Signs verified human/tenant context (`X-SCME-Principal-Context`, HMAC-SHA256, 60s TTL, method+path+SA bound)
        │  4. Strips client cookies & untrusted headers; blocks browser access to `/access/authorize`
        ▼
curriculum-scme (`scme-runtime@...`, ingress=internal)  [Dedicated standalone runtime `apps/scme/server.ts`]
        │  1. Verifies Google OIDC RS256 token, issuer, expiry, exact audience, & caller SA allowlist (`backend-runtime`)
        │  2. Independently verifies `X-SCME-Principal-Context` signature + method + path + SA + granular RBAC
        │  3. Uses independent Supabase PostgreSQL pool (`PG_POOL_MAX=3`), Cloud KMS (`curriculum-scme-master-key`),
        │     and Google Cloud Secret Manager (`scme-*` scoped)
        │  4. NEVER possesses `AUDIT_SIGNING_KMS_KEY_VERSION` or `MIGRATION_DATABASE_URL`
        ▼
Supabase PostgreSQL (`:6543` Supavisor) + Cloud KMS (`curriculum-scme-master-key`) + Secret Manager (SCME-scoped)
```

---

## 2. Supabase PostgreSQL Connection Budget Calculation

- Cloud Run `curriculum-scme` `maxScale`: **6** instances
- `PG_POOL_MAX`: **3** connections per instance
- **Total SCME maximum connections**: `6 × 3 = 18` connections against Supavisor transaction pooling (`:6543`)
- Combined with `unified-backend` runtime pool allocation, total connections remain conservatively below the Supabase Supavisor connection limit while preserving fast burst capacity and avoiding session-pool exhaustion.
- Runtime credentials: `curriculum-postgres-runtime-url` (`curriculum_runtime`, non-owner, `NOSUPERUSER NOBYPASSRLS`).
- Migration credentials (`curriculum-postgres-migration-url`, direct `:5432`) are **strictly prohibited** in `curriculum-scme` and actively rejected at startup by `ScmeDatabaseRuntime`.

---

## 3. Secret Manager Operation-to-Permission Matrix (`scme-runtime`)

All Secret Manager bindings MUST be **resource-scoped** (never project-wide). Pre-provisioned secret containers are preferred over broad project-level `secrets.create`.

| Adapter Operation (`server/scme/secretManagerAdapter.ts`) | Google Secret Manager API Permission | Recommended Least-Privilege Role / Custom Scope | Resource Scope |
|---|---|---|---|
| `readSecretVersion` | `secretmanager.versions.access` | `roles/secretmanager.secretAccessor` | Individual `scme-*` secrets + `curriculum-postgres-runtime-url`, `curriculum-scme-storage-vault-keys`, `curriculum-scme-storage-vault-active-key-id`, `curriculum-control-plane-secret` |
| `addSecretVersion` | `secretmanager.versions.add` | `roles/secretmanager.secretVersionAdder` | Individual `scme-*` secrets only |
| `disableSecretVersion`, `enableSecretVersion`, `destroySecretVersion` | `secretmanager.versions.disable`, `secretmanager.versions.enable`, `secretmanager.versions.destroy` | `roles/secretmanager.secretVersionManager` | Individual `scme-*` secrets only |
| `getSecretMetadata`, `listSecretVersions`, `getVersionState` | `secretmanager.secrets.get`, `secretmanager.versions.list`, `secretmanager.versions.get` | `roles/secretmanager.viewer` | Individual `scme-*` secrets only |
| `getIamPolicy` (read-only compliance verification) | `secretmanager.secrets.getIamPolicy` | Custom minimal read-only IAM inspection role (or `roles/secretmanager.viewer` + `getIamPolicy` only — **NEVER** `setIamPolicy`) | Individual `scme-*` secrets only |
| `verifyServiceReachability` | `secretmanager.secrets.list` (pageSize=1) or probe secret `get` | Narrow project-level `secretmanager.secrets.list` OR per-secret probe via `SCME_IAM_VERIFICATION_SECRET_ID` | Single probe secret (preferred) |
| `registerSecret` (container creation) | `secretmanager.secrets.create` | **Preferred**: pre-provision secret containers via IaC/Stage 7 and use `addSecretVersion` at runtime. If dynamic creation is explicitly approved, grant ONLY custom role with `secretmanager.secrets.create` excluding `setIamPolicy` and `secrets.delete`. | Project-scoped create ONLY if dynamically approved |
| **`setIamPolicy` / `deleteSecret`** | **PROHIBITED** | **NOT IMPLEMENTED & FORBIDDEN** (`roles/secretmanager.admin` strictly prohibited) | None |

**Explicitly Prohibited Secrets for `scme-runtime`**:
- `curriculum-postgres-migration-url` (blocked both by IAM and at runtime by `assertScmeAllowedSecretResource`)
- `curriculum-audit-chain-secret` and any central audit-signing private key (`AUDIT_SIGNING_KMS_KEY_VERSION`)
- Unrelated payment-provider provisioning secrets owned by `payment-provider-provisioner-runtime`

---

## 4. Proposed IAM Change Plan (For Human Approval — NOT Applied Live)

1. **`backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com`**
   - **ADD**: `roles/run.invoker` scoped strictly to `projects/curious-subject-477114-e4/locations/europe-west1/services/curriculum-scme`.
   - **KEEP**: `roles/cloudkms.signerVerifier` on `central-audit-ledger-signer`, `roles/secretmanager.secretAccessor` on `curriculum-postgres-runtime-url` and `curriculum-control-plane-secret`, telemetry roles.
   - **REMOVE (post-cutover once embedded fallback is retired)**: any direct `backend-runtime` bindings on `curriculum-scme-master-key` or `scme-*` managed secrets.

2. **`scme-runtime@curious-subject-477114-e4.iam.gserviceaccount.com`**
   - **ADD**: `roles/cloudkms.cryptoKeyEncrypterDecrypter` scoped strictly to `projects/curious-subject-477114-e4/locations/europe-west1/keyRings/curriculum-scme-ring/cryptoKeys/curriculum-scme-master-key`.
   - **ADD**: `roles/secretmanager.secretAccessor` scoped individually to `curriculum-postgres-runtime-url`, `curriculum-scme-storage-vault-keys`, `curriculum-scme-storage-vault-active-key-id`, `curriculum-control-plane-secret`.
   - **ADD**: Resource-scoped `secretAccessor`, `secretVersionAdder`, `secretVersionManager`, `viewer` (+ read-only `getIamPolicy`) strictly on pre-provisioned `scme-*` managed secrets.
   - **ADD**: Telemetry only (`roles/logging.logWriter`, `roles/monitoring.metricWriter`).
   - **VERIFY ABSENCE**: ZERO `roles/secretmanager.admin`, ZERO `setIamPolicy`, ZERO `roles/cloudkms.admin`, ZERO `central-audit-ledger-signer` access, ZERO `curriculum-postgres-migration-url` access, ZERO `roles/cloudsql.*`.

3. **`curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com`**
   - **ADD**: `roles/run.developer` scoped to `projects/curious-subject-477114-e4/locations/europe-west1/services/curriculum-scme`.
   - **ADD**: `roles/iam.serviceAccountUser` scoped to `projects/curious-subject-477114-e4/serviceAccounts/scme-runtime@curious-subject-477114-e4.iam.gserviceaccount.com`.
   - **CONFIRM**: `roles/artifactregistry.writer` on canonical `projects/curious-subject-477114-e4/locations/europe-west1/repositories/curriculum-registry`.

---

## 5. Artifact Registry Reconciliation Record

- **Canonical Repository**: `europe-west1-docker.pkg.dev/curious-subject-477114-e4/curriculum-registry`
- **Reconciled Legacy Discrepancy**: `docs/infrastructure/IAM_PERMISSION_MATRIX.md` and `server/csiime/iamSpecificationRegistry.ts` previously referenced `curriculum-images`, whereas all executable IaC (`deploy/provision-curriculum-gcp-foundation.sh`, `cloudbuild.yaml`, `.github/workflows/deploy-*.yml`, all `deploy/cloud-run/*.yaml` manifests, and `server/releasePipelineGovernance.test.ts`) use `curriculum-registry`. Both documentation and IAM specification registry have been reconciled to `curriculum-registry`.

---

## 6. Safe Cutover & Rollback Procedure

### Cutover Sequence
1. Human operator reviews and approves IAM change plan in Section 4 and confirms `curriculum-scme-master-key` and required Secret Manager containers exist in `curious-subject-477114-e4`.
2. Trigger `.github/workflows/deploy-curriculum-scme.yml` (manual approval in `production` environment) to build, push immutable `@sha256:` image to `curriculum-registry/curriculum-scme`, and deploy internal-only `curriculum-scme`.
3. Verify `curriculum-scme` `/api/v1/scme/health` and `/readyz` return HTTP `200`, and confirm `ingress: internal` + `serviceAccountName: scme-runtime@...`.
4. Update `unified-backend` Cloud Run env vars:
   - Set `SCME_SERVICE_URL=https://curriculum-scme-797788066041.europe-west1.run.app`
   - Set `SCME_SERVICE_AUDIENCE=https://curriculum-scme-797788066041.europe-west1.run.app`
   - Ensure `SCME_EMBEDDED_FALLBACK_ENABLED` is UNSET (mutually exclusive with `SCME_SERVICE_URL` — `unified-backend` will disable embedded `ScmeService` and proxy `/api/v1/scme/*` over authenticated OIDC).
5. Verify authenticated platform admin calls through `unified-backend` (`/api/v1/scme/readiness`, `/api/v1/scme/dashboard`, `/api/v1/scme/credentials`) succeed and durable outbox drains cleanly on `curriculum-scme`.

### Controlled Rollback Sequence (Zero Split-Brain)
1. Scale `curriculum-scme` traffic/revisions to maintenance or pause external routing first so no dual outbox workers compete.
2. On `unified-backend`, unset `SCME_SERVICE_URL` and set `SCME_EMBEDDED_FALLBACK_ENABLED=true` in a single atomic Cloud Run revision update (never setting both simultaneously).
3. Verify `unified-backend` `/api/v1/readyz` reports `scmeHydrated: true` and `GET /api/v1/scme/readiness` succeeds.
