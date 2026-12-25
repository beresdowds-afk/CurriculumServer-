# CS-SCME Dedicated Cloud SQL PostgreSQL 17 Architecture

- **GCP Project:** `curious-subject-477114-e4` (Project Number `797788066041`)
- **Primary Region:** `europe-west1`
- **Authoritative Control Plane:** Google Cloud Build (GitHub `beresdowds-afk/CurriculumServer-` is source/history ONLY; zero GitHub Actions)
- **Implementation Status:** `Implemented in repository` (Live GCP provisioning `NOT EXECUTED` — awaiting explicit human & PIAM approval)

---

## 1. Fundamental Architectural Isolation Boundaries

Curriculum Server strictly separates database infrastructure across four non-overlapping isolation boundaries:

| Boundary | Workload | Database Engine & Platform | Canonical Instance / Database | Isolation Rule |
|---|---|---|---|---|
| **1. Central Platform** | `unified-backend`, `curriculum-server` | Supabase PostgreSQL 17 | Central Supabase PG17 | Retains all central Curriculum Server schemas (`production.*`, `control_plane.central_audit_*`, `control_plane.cmag_provider_configs`, etc.). Never shares runtime DB credentials with SCME. |
| **2. Dedicated SCME** | `curriculum-scme` (Secrets & Cryptographic Key-Access Engine) | **Dedicated Google Cloud SQL PostgreSQL 17** | `curriculum-scme-postgres` / `curriculum_scme` (`curious-subject-477114-e4:europe-west1:curriculum-scme-postgres`) | Dedicated instance exclusively for SCME-owned state (`control_plane.scme_*`). Zero school data, zero central Curriculum Server tables, zero Curriculum Flow sharing. |
| **3. Curriculum Flow Standalone Schools** | Standalone school tenants | Separate Cloud SQL PostgreSQL 17 infrastructure | `curriculum-postgres-prod` / `curriculum-postgres-primary` or per-tenant/customer-owned Cloud SQL | Strictly separate from `curriculum-scme-postgres`. Neither SCME nor Curriculum Flow may connect to the other's Cloud SQL instance. |
| **4. Other EastForte Products** | RentMyCar / Rentmaikar & other organisational products | Outside Curriculum Server boundaries | External / Separate | Strictly prohibited from both SCME Cloud SQL and Curriculum Flow Cloud SQL (`validateDatabaseAllocation` rejects `rentmycar` / `rentmaikar`). |

---

## 2. Dedicated SCME Cloud SQL Specification (Proposed for Human Approval)

| Parameter | Canonical Specification | Status |
|---|---|---|
| Instance Name | `curriculum-scme-postgres` | `Implemented in repository` |
| Connection Name | `curious-subject-477114-e4:europe-west1:curriculum-scme-postgres` | `Implemented in repository` |
| Database Name | `curriculum_scme` (UTF8 / `en_US.UTF8`) | `Implemented in repository` |
| Engine & Edition | `POSTGRES_17`, Cloud SQL Enterprise | `Implemented in repository` |
| High Availability | `REGIONAL` (multi-zone synchronous standby) | `Implemented in repository` |
| Machine Tier (Conservative Recommendation) | `db-custom-2-7680` (2 vCPU, 7.5 GiB RAM; `max_connections` ~100) — **subject to human cost & capacity approval** | `Designed` |
| Storage | 50 GB SSD with `--storage-auto-increase` | `Designed` |
| Networking | **Private IP ONLY** (`--no-assign-ip`, VPC private service access `--network=$_PRIVATE_NETWORK`); **zero public IPv4/IPv6**, **zero `0.0.0.0/0`** | `Implemented in repository` |
| Encryption at Rest | Separate Cloud SQL CMEK (`projects/curious-subject-477114-e4/locations/europe-west1/keyRings/curriculum-scme-ring/cryptoKeys/curriculum-scme-cloudsql-cmek`) when `_ENABLE_CMEK=true`; **NEVER reuses `curriculum-scme-master-key`** | `Implemented in repository` |
| Deletion Protection | `--deletion-protection` enabled | `Implemented in repository` |
| Automated Backups & PITR | Daily automated backup (`02:00` UTC), 30 retained backups, 7-day transaction logs, PITR enabled | `Implemented in repository` |
| Transport Security | `--require-ssl` (`ENCRYPTED_ONLY`) + Cloud SQL Auth Proxy Unix socket or private TLS `verify-full` | `Implemented in repository` |

---

## 3. Connection Pool Budget Calculation

`server/scme/scmeDatabaseRuntime.ts` (`calculateScmeConnectionBudget`) enforces bounded connection accounting against Cloud SQL PostgreSQL `max_connections`:

- `curriculum-scme` Cloud Run `maxScale = 6`, per-instance `PG_POOL_MAX = 3` → **18 runtime connections max**
- Migration / reconciliation jobs (`scme_migrator`) → **4 connections reserved**
- Break-glass admin / DBA maintenance → **6 connections reserved**
- Monitoring / telemetry overhead → **4 connections reserved**
- **Total budgeted connections:** `32 <= 100` (headroom: `68` connections; rejects any configuration exceeding `85%` of `max_connections`).

---

## 4. IAM Permission Matrix (Least Privilege)

| Principal | Role Class | Exact Required Permissions | Explicitly Prohibited |
|---|---|---|---|
| `curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com` | Build, Provision & Deployment Identity | Cloud SQL provisioning/admin (scoped to approved pipelines), Cloud Run deploy (`curriculum-scme`), Artifact Registry write (`curriculum-registry`), Secret Manager access to `curriculum-scme-postgres-migration-url` & `curriculum-control-plane-secret` during approved migration runs, `iam.serviceAccountUser` on `scme-runtime` | Broad `roles/owner` or `roles/editor`; self-approving PIAM/Cloud Build approvals; running as runtime SA |
| `scme-build-validator@curious-subject-477114-e4.iam.gserviceaccount.com` | Read-Only Validation Identity | Cloud Build log writer, read-only source/validation execution on ephemeral PG17 | Any Cloud SQL mutation, any Artifact Registry push, any Cloud Run deploy, any production secret access |
| `scme-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | `curriculum-scme` Cloud Run Runtime Identity | `roles/cloudsql.client` (scoped to `curriculum-scme-postgres`), `roles/secretmanager.secretAccessor` ONLY on `curriculum-scme-postgres-runtime-url`, `curriculum-scme-storage-vault-keys`, `curriculum-scme-storage-vault-active-key-id`, `curriculum-control-plane-secret`; `roles/cloudkms.cryptoKeyEncrypterDecrypter` ONLY on `curriculum-scme-master-key` | Access to `curriculum-scme-postgres-migration-url`, central Supabase secrets, `curriculum-postgres-runtime-url`, `AUDIT_SIGNING_KMS_KEY_VERSION`, or Cloud SQL admin |
| `backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | Central Backend Caller Identity | `roles/run.invoker` on `curriculum-scme` (OIDC audience `https://curriculum-scme-797788066041.europe-west1.run.app`) | Direct SQL/network access to `curriculum-scme-postgres` or direct access to `curriculum-scme-master-key` |
| Default Compute / Cloud Build SAs & `vertex-express` | **PROHIBITED** | None | Strictly banned across all triggers, pipelines, and manifests |
