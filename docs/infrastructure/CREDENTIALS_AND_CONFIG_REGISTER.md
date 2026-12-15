# Credentials and Environment Configuration Register (Reconciled Summary — Superseded by Stage 7 Register)

> **Authoritative Register Notice:** The historical Cloud SQL-oriented configuration table previously stored in this file (`curriculum-backend`, `cs_app_user`, and obsolete Cloud SQL placeholders) has been **superseded** by the approved Stage 7 production credentials foundation:
>
> **[`docs/infrastructure/PRODUCTION_SECRETS_AND_CREDENTIALS_REGISTER.md`](./PRODUCTION_SECRETS_AND_CREDENTIALS_REGISTER.md)**
>
> All production secret inventories, Supabase PostgreSQL runtime/migration credential separation rules, Google Cloud Secret Manager destinations, Google Cloud KMS resources, least-privilege IAM matrices, rotation/recovery procedures, and deferred third-party exclusions are governed authoritatively by `PRODUCTION_SECRETS_AND_CREDENTIALS_REGISTER.md`.

---

## Reconciled Architecture Summary

| Domain | Approved Production Architecture (Stage 7) | Reconciled Change from Legacy Register |
| :--- | :--- | :--- |
| **Central Database Provider** | **Supabase PostgreSQL 16+** (`DATABASE_PROVIDER=supabase_postgres`, `DATABASE_POOL_MODE=supavisor_transaction`, `PGSSLMODE=verify-full`) | Replaces obsolete Cloud SQL placeholders and `cs_app_user`. Cloud SQL must **not** be provisioned for the central Curriculum Server database. |
| **Database Credential Separation** | Runtime: `curriculum_runtime` (Supavisor `:6543`, `NOSUPERUSER NOBYPASSRLS`) via `curriculum-postgres-runtime-url` (`DATABASE_URL`).<br>Migrations: dedicated migration role (Direct/Session `:5432`) via `curriculum-postgres-migration-url` (`MIGRATION_DATABASE_URL`) — **zero fallback** to `DATABASE_URL`, **never** mounted on runtime services. | Eliminates single shared DB credential (`cs_app_user`) and isolates privileged schema migration access exclusively to `curriculum-ci-deployer`. |
| **Backend & SCME Services** | `unified-backend` (`backend-runtime@...`) and internal-only `curriculum-scme` (`scme-runtime@...`) | Replaces legacy placeholder service name `curriculum-backend`. |
| **Vertex AI / Gemini** | Keyless GCP service-account impersonation (`backend-runtime` -> `ais-gemini-key-896645ef4fc7445@797788066041.iam.gserviceaccount.com`, `GOOGLE_GENAI_USE_VERTEXAI=true`) | Removes obsolete static `GEMINI_API_KEY` from core production runtime requirements. |
| **Cryptographic Keys** | Google Cloud KMS (`curriculum-scme-ring/cryptoKeys/curriculum-scme-master-key` for SCME envelope encryption; `curriculum-audit-signing/cryptoKeys/central-audit-ledger-signer` `EC_SIGN_P256_SHA256` for central audit signing). Zero private keys exported to Secret Manager. | Separates cryptographic private key material permanently inside Cloud KMS. |
| **Core Platform Secrets** | GCP Secret Manager (`curriculum-postgres-runtime-url`, `curriculum-postgres-migration-url`, `curriculum-control-plane-secret`, `curriculum-platform-admin-credentials`, `curriculum-google-oidc-client-id`, `curriculum-google-oidc-client-secret`, `curriculum-scme-storage-vault-keys`, `curriculum-scme-storage-vault-active-key-id`, plus CS-IIME/PIAM secrets where required) | Scopes IAM strictly per individual secret and blocks all privileged secrets from frontend services (`curriculum-server`, `curriculum-flow`). |
| **Third-Party Integration Credentials** | **Explicitly Deferred (Stage 7 Exclusion)**: Payment gateways (Paystack/OPay), SMS/WhatsApp/Email delivery (Sendchamp/Termii/Meta/Resend), Domain registrars (GO54/Namecheap/Cloudflare), External transport/tracking (Traccar), External verification/AI/webhook keys | Separated cleanly from Stage 7 core platform secrets so no third-party credentials are configured prematurely. |

No secret values, database passwords, connection strings, or private keys are stored in this repository.
