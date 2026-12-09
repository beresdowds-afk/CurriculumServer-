# Curriculum Server — Audit Signing Key Governance Infrastructure Requirements

> **Operational Boundary**: No GCP IAM bindings, Cloud KMS resources, Secret Manager entries, or Cloud Run deployments have been modified by application code changes. Provisioning the resources below must be executed by authorized GCP platform administrators through the approved infrastructure change workflow.

---

## 1. Cryptographic Architecture Summary

- **Dedicated Key Purpose**: Separate audit ledger integrity signing permanently from general application secrets (`CONTROL_PLANE_SECRET`, session signing keys, backup encryption keys, and SCME envelope DEK keys).
- **Algorithm**: Google Cloud KMS Asymmetric Signing — **`EC_SIGN_P256_SHA256`** (FIPS 186-4 ECDSA on NIST P-256 with SHA-256 digest).
- **Private Key Custody**: Generated inside Google Cloud KMS (recommended protection level: `HSM` or `SOFTWARE` per compliance tier). Private key material **never leaves Cloud KMS** and never enters Cloud Run memory, logs, PostgreSQL, or API responses.
- **Verification**: Public SPKI PEM keys are fetched via Cloud KMS `getPublicKey`, fingerprinted (`SHA-256`), and stored in `control_plane.central_audit_signing_keys` alongside key lifecycle metadata so active, `verify_only`, and `retired` historical versions remain verifiable offline indefinitely.

---

## 2. Required Google Cloud KMS Resources

Target GCP Project: **`curious-subject-477114-e4`**  
Target Region: **`europe-west1`**

| Resource | Exact Canonical Name | Settings |
| --- | --- | --- |
| Key Ring | `projects/curious-subject-477114-e4/locations/europe-west1/keyRings/curriculum-audit-signing` | Regional (`europe-west1`) |
| CryptoKey | `projects/curious-subject-477114-e4/locations/europe-west1/keyRings/curriculum-audit-signing/cryptoKeys/central-audit-ledger-signer` | Purpose: `ASYMMETRIC_SIGN`<br>Algorithm: `EC_SIGN_P256_SHA256`<br>Protection Level: `HSM` (preferred) or `SOFTWARE`<br>Destroy scheduled duration: `>= 30d` (never destroy versions needed for audit retention) |
| Initial Version | `.../cryptoKeys/central-audit-ledger-signer/cryptoKeyVersions/1` | State: `ENABLED` |

### Reference Provisioning Commands (Operator-Executed Only)

```bash
# 1. Create dedicated audit signing key ring
gcloud kms keyrings create curriculum-audit-signing \
  --project=curious-subject-477114-e4 \
  --location=europe-west1

# 2. Create asymmetric ECDSA P-256 signing key (never share with SCME or general secrets)
gcloud kms keys create central-audit-ledger-signer \
  --project=curious-subject-477114-e4 \
  --location=europe-west1 \
  --keyring=curriculum-audit-signing \
  --purpose=asymmetric-signing \
  --default-algorithm=ec-sign-p256-sha256 \
  --protection-level=hsm \
  --skip-initial-version-creation=false
```

---

## 3. Least-Privilege GCP IAM Requirements

Do **not** grant `roles/cloudkms.admin` to any application runtime service account. Do **not** grant any KMS signing role to frontend service accounts.

| Principal | Resource Scope | Required Role | Purpose |
| --- | --- | --- | --- |
| `backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` (or dedicated `audit-ledger-signer@curious-subject-477114-e4.iam.gserviceaccount.com` if separated) | CryptoKey `central-audit-ledger-signer` ONLY | `roles/cloudkms.signerVerifier` | Call `:asymmetricSign` and `/publicKey` on the audit signing key only |
| Platform Security / Key Custodian Break-Glass Group | KeyRing `curriculum-audit-signing` | `roles/cloudkms.admin` (PIAM / JIT approval required) | Create new `CryptoKeyVersion` for rotation; disable retired versions |
| Frontend / Public Services | None | **NONE** | Explicitly prohibited from KMS signing access |

### Reference Key-Scoped IAM Binding (Operator-Executed Only)

```bash
gcloud kms keys add-iam-policy-binding central-audit-ledger-signer \
  --project=curious-subject-477114-e4 \
  --location=europe-west1 \
  --keyring=curriculum-audit-signing \
  --member="serviceAccount:backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com" \
  --role="roles/cloudkms.signerVerifier"
```

---

## 4. Cloud Run Runtime Environment Configuration (`unified-backend`)

Production mode **fails closed** on startup if `AUDIT_SIGNING_KMS_ACTIVE_KEY_VERSION` (or `AUDIT_SIGNING_KMS_KEY_RESOURCE` + `AUDIT_SIGNING_KMS_KEY_VERSION_NUMBER`) is absent.

### Required Non-Secret Environment Variables

```env
AUDIT_SIGNING_GCP_PROJECT_ID=curious-subject-477114-e4
AUDIT_SIGNING_KMS_KEY_RESOURCE=projects/curious-subject-477114-e4/locations/europe-west1/keyRings/curriculum-audit-signing/cryptoKeys/central-audit-ledger-signer
AUDIT_SIGNING_KMS_ACTIVE_KEY_VERSION=projects/curious-subject-477114-e4/locations/europe-west1/keyRings/curriculum-audit-signing/cryptoKeys/central-audit-ledger-signer/cryptoKeyVersions/1
AUDIT_SIGNING_KMS_HISTORICAL_KEY_VERSIONS=
AUDIT_SIGNING_SERVICE_IDENTITY=backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com
AUDIT_SIGNING_ALLOWED_CALLERS=curriculum-server-audit-ledger,unified-backend-audit-ledger
```

### Optional Controlled Migration Secret (Verify-Only for Pre-Migration Historical HMAC Rows)

If production PostgreSQL already contains historical rows signed with legacy HMAC-SHA256 prior to Cloud KMS cutover:
- Store the historical verification key in Google Cloud Secret Manager (`curriculum-scme-audit-legacy-hmac-verify`) and mount it as `AUDIT_LEGACY_HMAC_VERIFICATION_KEYS` (`{"legacy-hmac-v1":"<historical-secret>"}`), **OR** temporarily set `AUDIT_ALLOW_LEGACY_CONTROL_PLANE_HMAC_VERIFY=true` solely while migrating historical rows.
- Legacy HMAC keys are loaded strictly in **`verify_only`** mode and can **never** sign new audit events.

---

## 5. Database Migration Sequence

Before deploying the updated application revision, apply migrations in order using the dedicated migration role (`MIGRATION_DATABASE_URL`):
1. `076_durable_central_audit_ledger.sql`
2. `077_audit_signing_key_governance.sql`

```bash
npm run db:migrate:status
npm run db:migrate
```

---

## 6. Safe Key Rotation & Retirement Procedure

1. **Create new KMS CryptoKeyVersion** (`vN+1`) under `central-audit-ledger-signer` in `ENABLED` state (`gcloud kms keys versions create ...`).
2. **Execute application cutover** via `POST /api/v1/control-plane/audit-ledger/signing-keys/rotate` (`super_admin` authenticated):
   - Fetches and validates SPKI public key PEM for `vN+1`.
   - Executes a live cryptographic sign/verify readiness probe against `vN+1` before switching.
   - Demotes `vN` to `verify_only` and promotes `vN+1` to `active` transactionally.
3. **Update Cloud Run env config**: set `AUDIT_SIGNING_KMS_ACTIVE_KEY_VERSION` to `vN+1` and append `vN` to `AUDIT_SIGNING_KMS_HISTORICAL_KEY_VERSIONS`.
4. **Verify end-to-end chain integrity**: call `GET /api/v1/control-plane/verify-ledger` and confirm `isValid: true` across all historical and new records.
5. **Retire old version `vN`**:
   - Call `POST /api/v1/control-plane/audit-ledger/signing-keys/retire` for `vN` (retains public key PEM in `central_audit_signing_keys` for indefinite historical verification).
   - Disable `vN` for signing in Cloud KMS (`gcloud kms keys versions disable <N> ...`). **Do NOT destroy** `vN` while audit retention policy requires KMS public-key attestation.
