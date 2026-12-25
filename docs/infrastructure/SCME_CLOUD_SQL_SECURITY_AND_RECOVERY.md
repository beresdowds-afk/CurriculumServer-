# CS-SCME Dedicated Cloud SQL Security, Cryptography & Recovery Governance

- **Target Instance:** `curious-subject-477114-e4:europe-west1:curriculum-scme-postgres` (`curriculum_scme`)
- **Implementation Status:** `Implemented in repository` (Live GCP security controls & backup tests `NOT EXECUTED` pending live provisioning approval)

---

## 1. Instance & Network Security Controls

1. **Private IP Only:** Provisioned strictly with `--no-assign-ip` attached to the approved private VPC (`_PRIVATE_NETWORK`). Post-provisioning verification (`provision-scme-cloud-sql.cloudbuild.yaml`) fails closed if `ipConfiguration.ipv4Enabled === true` or if any `authorizedNetworks` exist.
2. **Encrypted Transport Only:** Cloud SQL requires SSL (`--require-ssl` / `ENCRYPTED_ONLY`). `scmeDatabaseRuntime.ts` enforces either Cloud SQL Auth Proxy Unix socket (`/cloudsql/curious-subject-477114-e4:europe-west1:curriculum-scme-postgres`) or private-RFC1918 TCP with `PGSSLMODE=verify-full` and pinned CA certificate.
3. **Zero Public Cloud Run Ingress:** `curriculum-scme` enforces `run.googleapis.com/ingress: internal`, `--no-allow-unauthenticated`, and zero `allUsers`/`allAuthenticatedUsers` IAM bindings.

---

## 2. Database Identity Separation & RBAC / RLS Enforcement

| PostgreSQL Identity | Secret Manager Binding | Privileges on `curriculum_scme` |
|---|---|---|
| `scme_runtime_user` | `curriculum-scme-postgres-runtime-url` | `LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`. `USAGE` on `control_plane`, `production`. CRUD (`SELECT, INSERT, UPDATE, DELETE`) on the 13 mutable `control_plane.scme_*` tables. **Append-only (`SELECT, INSERT`)** on `control_plane.scme_access_events`. **Read-only (`SELECT`)** on `control_plane.scme_schema_migrations`. **`REVOKE ALL`** on `control_plane.authorization_context_keys`. `EXECUTE` on the 5 `SECURITY DEFINER` HMAC context helpers. |
| `scme_migrator` | `curriculum-scme-postgres-migration-url` | Dedicated schema/data migration identity used exclusively by approved Cloud Build Pipelines C & D. **NEVER mounted into `curriculum-scme` Cloud Run.** |

- **Forced Row-Level Security:** All 14 `control_plane.scme_*` tables enforce `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY` verified via HMAC-SHA256 session tokens (`production.is_verified_control_plane_context()`).
- **Immutable Audit Trigger:** `control_plane.scme_access_events` enforces `BEFORE UPDATE OR DELETE` trigger `scme_access_events_immutable` calling `control_plane.reject_scme_audit_mutation()`.
- **Ciphertext-Only Envelope Constraint:** `control_plane.scme_encrypted_envelopes` enforces a `CHECK` constraint permitting only valid encrypted envelope prefixes (`kms-v1.`, `v1.`, `v2.`, `enc:v`). Plaintext secrets are rejected at both the database schema and migration engine layers.

---

## 3. Cryptographic Key Separation (Cloud KMS)

| Key Resource | Purpose | Principal With Crypto Access | Separation Rule |
|---|---|---|---|
| `.../keyRings/curriculum-scme-ring/cryptoKeys/curriculum-scme-master-key` | Application-level SCME envelope wrapping / unwrapping | `scme-runtime` ONLY | **NEVER used as Cloud SQL storage CMEK.** |
| `.../keyRings/curriculum-scme-ring/cryptoKeys/curriculum-scme-cloudsql-cmek` | Optional Cloud SQL disk & backup CMEK encryption | Cloud SQL Service Agent (`service-797788066041@gcp-sa-cloud-sql.iam.gserviceaccount.com`) ONLY | Strictly separate from `curriculum-scme-master-key` and `AUDIT_SIGNING_KMS_KEY_VERSION`. Enforced in `provision-scme-cloud-sql.cloudbuild.yaml`. |
| `AUDIT_SIGNING_KMS_KEY_VERSION` | Central Curriculum Server hash-chained audit ledger signing | Central backend ONLY | Strictly forbidden on `curriculum-scme` manifest and runtime SA. |

---

## 4. Backup, PITR, Recovery Targets & Restoration Testing

- **Automated Backups:** Daily automated backups at `02:00` UTC with `30` retained snapshots (`--retained-backups-count=30`).
- **Point-in-Time Recovery (PITR):** Enabled with `7`-day write-ahead transaction log retention (`--enable-point-in-time-recovery`, `--retained-transaction-log-days=7`).
- **Deletion Protection:** Enabled (`--deletion-protection`) on `curriculum-scme-postgres`.
- **Configurable Operational Targets (Not Yet Live-Measured):**
  - *Target RPO (Configurable):* Up to 5 minutes via Cloud SQL PITR transaction logs (must be verified operationally after live provisioning — no live guarantee claimed prior to verification).
  - *Target RTO (Configurable):* 30–60 minutes for regional failover or isolated point-in-time clone restoration (must be measured in live restoration drills).
- **Mandatory Isolated Restoration Testing:** Backup and PITR restoration drills MUST restore into a **separate temporary isolated clone instance** (never overwriting live `curriculum-scme-postgres`), verify `control_plane.scme_schema_migrations` completeness, verify SHA-256 table counts/checksums and `scme_encrypted_envelopes` integrity, and then destroy the temporary drill clone under approved governance.

---

## 5. Monitoring, Alerting, Incident Response & Rotation

- **Database Audit & Telemetry Flags:** `log_connections=on`, `log_disconnections=on`, `log_checkpoints=on`, `log_lock_waits=on`, `pgaudit.log=ddl` routed to Google Cloud Logging.
- **Required Production Alerts (To Configure in GCP Monitoring):**
  - Cloud SQL CPU > 80% (5m), memory > 85%, storage free < 20%, connection count > 80% of budget (`> 26` active connections).
  - Failed login / TLS handshake spikes or `scme_runtime_user` RLS denial spikes.
  - Automated backup failure or PITR log archival lag.
  - `curriculum-scme` `/readyz` returning HTTP 503 (`databaseConnectivity`, `migrationCompleteness`, or `cryptographicServiceReadiness` false).
- **Credential & Key Rotation:**
  - `scme_runtime_user` and `scme_migrator` passwords rotate via Secret Manager new version + staged Cloud Run revision rollout with zero plaintext logging.
  - `CONTROL_PLANE_SECRET` rotates by updating `control_plane.authorization_context_keys` prior to rolling `curriculum-scme`.
  - All break-glass recovery actions require dual human authorization (`requester !== approver`) and PIAM approval recording.
