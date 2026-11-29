# Provisioning Readiness Remediation Architecture & Operations Runbook

## 1. Scope & Remediated Feature Catalog (Features 20–25 and 33–36)

All 10 remediated features have independent, versioned, validated templates in `src/data/remediatedFeatureTemplates.ts` and are independently evaluable by the Authoritative Provisioning Readiness Engine (`server/features/provisioningReadinessEngine.ts`). Parent bundles (such as `campus_logistics`) never confer automatic readiness onto child features.

| No. | Feature | Canonical ID | Ownership | Migrations | Primary Capability ID |
|---|---|---|---|---|---|
| 20 | School Finance | `feat_bursary_billing` | Curriculum Flow | `029, 030, 036, 037, 045, 049` | `school_finance_accounting` |
| 21 | Gate Security & Guardian Pickup | `feat_logistics_gate_security` | Curriculum Flow | `023, 046, 050` | `independent_logistics_extensions` |
| 22 | Digital Library | `feat_logistics_elibrary` | Curriculum Flow | `023, 047, 050` | `independent_logistics_extensions` |
| 23 | Boarding House Management | `feat_logistics_boarding_house` | Curriculum Flow | `023, 050` | `independent_logistics_extensions` |
| 24 | School Transport | `feat_logistics_transportation` | Curriculum Flow | `023, 050` | `independent_logistics_extensions` |
| 25 | Quality Assurance | `feat_quality_assurance` | Curriculum Flow | `050` | `quality_assurance_engine` |
| 33 | Custom Domain & White-label | `feat_custom_domain_whitelabel` | Curriculum Server | `048` | `custom_domain_whitelabel` |
| 34 | Hybrid Edge Synchronisation | `feat_hybrid_edge_synchronisation` | Curriculum Server | `048` | `hybrid_edge_synchronisation` |
| 35 | Central Storage Services | `feat_central_storage_services` | Curriculum Server | `047` | `central_storage_services` |
| 36 | Payment Provider Connectivity | `feat_payment_provider_connectivity` | Curriculum Server | `049` | `payment_provider_connectivity` |

## 2. Authoritative Readiness & 17-State Lifecycle Governance

- **12 Readiness Statuses**: `not_registered`, `registered_not_implemented`, `partially_implemented`, `implemented_not_provisionable`, `schema_ready`, `security_verified`, `integration_pending`, `externally_blocked`, `ready_for_staging`, `production_ready`, `degraded`, `blocked`.
- **12 Evaluation Dimensions**: `registration`, `template`, `backend`, `database`, `security`, `dependencies`, `storage`, `integrations`, `infrastructure`, `acceptance`, `provisioning`, `health`.
- **Human-Approval Boundary**: Standard feature provisioning (`DISCOVER -> SELECT -> COMPATIBILITY_CHECK -> VALIDATE -> PLAN -> PROVISION -> MIGRATE -> CONFIGURE -> VERIFY -> ACTIVATE`) is fully automated without human friction. Explicit human approval (`APPROVAL` state) is enforced **only** for:
  1. Dedicated GCP project creation (`requiresGcpProjectCreation: true`)
  2. GCP billing account association (`requiresBillingAssociation: true`)
  3. Privileged financial / payment provider onboarding & credential operations (`feat_payment_provider_connectivity`)

## 3. Database & Forced-RLS Migrations (`047`–`050`)

- `047_provisioning_readiness_and_central_storage.sql`: Readiness evidence store, durable provisioning runs, Central Storage entitlements/allocations/objects/immutable audit events.
- `048_custom_domain_whitelabel_and_edge_sync.sql`: Custom domain bindings with DB-enforced DNS+TLS activation CHECK and global active uniqueness index, DNS records, white-label branding profiles, cryptographic edge sync nodes, idempotent offline mutation queue, conflicts, checkpoints, immutable audits.
- `049_payment_connectivity_and_school_finance_accounting.sql`: `billing.payment_provider_accounts`, `billing.payment_provider_provisioning_ops`, and isolated `school_finance` double-entry accounting (`chart_of_accounts`, immutable `journal_entries` & `journal_lines` with `total_credit_minor = total_debit_minor`, `expenses`, `payroll_runs`, `disbursements`).
- `050_logistics_geofencing_and_qa_execution_engine.sql`: Boarding house night curfew roll-calls, transport telemetry nonce replay guard, and immutable `qa_execution_runs` & `qa_check_results`.

## 4. Operational Scripts & Cloud Run Deployment

- Run database migrations (fail-closed): `MIGRATION_DATABASE_URL=... ./scripts/run-migrations.sh`
- Provision tenant schema/database: `ADMIN_DATABASE_URL=... ./scripts/provision-tenant-db.sh <tenant_uuid>`
- Provision Central Storage GCS bucket & prefix: `GCP_PROJECT_ID=... CENTRAL_STORAGE_GCS_BUCKET=... ./scripts/provision-central-storage.sh <tenant_uuid>`
- Deploy Payment Provider Provisioner Job: `gcloud run jobs replace infra/cloud-run/payment-provider-provisioner-job.yaml --region=europe-west1`
- Verify Cloud Run Jobs: `GCP_PROJECT_ID=... ./scripts/verify-cloud-run-jobs.sh`

## 5. External Production Dependencies (Explicitly Gated)

No external provider, DNS propagation, TLS issuance, or live database check is fabricated in code or tests. The following require operator-supplied credentials in staging/production before transitioning from `externally_blocked` / `integration_pending` to `production_ready`:
- Live PostgreSQL 16 instance (`DATABASE_URL` + `MIGRATION_DATABASE_URL`) with migrations `001`–`050` applied
- Google Cloud Secret Manager & GCS bucket (`GCP_PROJECT_ID`, `STORAGE_VAULT_KEYS`, `CENTRAL_STORAGE_GCS_BUCKET`)
- Registrar API credentials (`CLOUDFLARE_API_TOKEN` / `NAMECHEAP_API_KEY` / `GCP_DOMAINS_ACCESS_TOKEN`) & authoritative DNS/TLS ingress
- Live PSP credentials & Cloud Run Job (`PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY`, `PAYMENT_PROVIDER_PROVISIONER_JOB_NAME`, `BILLING_PAYMENTS_SERVICE_URL`)
- Live Traccar GPS server & telemetry HMAC secret (`TRACCAR_BASE_URL`, `TRACCAR_API_TOKEN`, `TRANSPORT_TELEMETRY_HMAC_SECRET`)
