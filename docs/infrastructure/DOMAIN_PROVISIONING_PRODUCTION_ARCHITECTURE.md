# Curriculum Server & Curriculum Flow — Production Domain Provisioning Architecture, Ingress Reconciliation & Security Specification

**Repository:** `beresdowds-afk/CurriculumServer-`  
**Target Production GCP Project:** `curious-subject-477114-e4` (`europe-west1`)  
**Status Classification Notice:** This document explicitly distinguishes between **(1) Implemented in code**, **(2) Tested with mocks**, **(3) Verified against provider sandbox**, **(4) Configured in production**, and **(5) Independently verified in production**. Zero live production infrastructure, DNS, registrar, certificate, IAM, or database mutations were performed during this remediation.

---

## 1. End-to-End Domain Provisioning Architecture

The domain provisioning architecture operates within the existing authoritative control-plane boundaries without introducing competing orchestrators:

- **Control Plane Authority (`curriculum-server`)**: Hosts `CustomDomainService`, `DnsExecutionService`, `TrustedDomainVerificationService`, `DomainLifecycleService`, `FeatureProvisioningOrchestrator`, `CS-IIME`, `CS-TAME`, and `PIAM`.
- **Application Runtime (`curriculum-flow` & Dedicated School Cloud Run Services)**: Absorbs all school subdomain (`{slug}.curriculumflow.com.ng`) and custom school domain traffic. School workloads are strictly forbidden from targeting `curriculum-server`.
- **Canonical Platform Domains (Immutable & Protected)**:
  - `curriculumserver.com.ng` -> `curriculum-server`
  - `www.curriculumserver.com.ng` -> `curriculum-server`
  - `curriculumflow.com.ng` -> `curriculum-flow`
  - `www.curriculumflow.com.ng` -> `curriculum-flow`
  - Backend API authority: `unified-backend`
- **CI/CD Authority**: Google Cloud Build remains the sole build and deployment authority (`0` GitHub Actions workflows).

---

## 2. Authoritative Domain Registry & Data Model Reconciliation

Two historical registries existed (`control_plane.cs_iime_tenant_workload_routes` in Migration 059 and `production.custom_domain_bindings` + `production.custom_domain_dns_records` in Migration 048). They are now reconciled as follows:

1. **Single Authoritative Routing Decision (`PostgresCsTameRepository.lookupRouteByHostname` + Migration `089_domain_provisioning_reconciliation.sql`)**:
   - Primary routing authority: `control_plane.cs_iime_tenant_workload_routes` joined with `control_plane.cs_iime_workload_placements` and reconciled with `production.custom_domain_bindings`.
   - Fallback lookup from `production.custom_domain_bindings` joins `control_plane.cs_iime_workload_placements` so dedicated school instances resolve to their actual placement (`infrastructure_architecture`, `target_service_name`, `target_service_url`), eliminating the legacy defect that blindly forced all custom domains to `shared_multitenant` / `curriculum-flow`.
   - Any cross-registry mismatch between hostname, `tenant_id`, `application_instance_id`, and `placement_id` fails closed with `500 INVALID_ROUTING_CONFIGURATION`.
   - Authoritative SQL view: `control_plane.authoritative_domain_routes` (defined in Migration 089, statically validated only; **NOT** yet applied to production).
2. **Error Differentiation in CS-TAME (`CsTameApplicationRouter`)**:
   - Unregistered hostname -> `404 UNKNOWN_DOMAIN`
   - Database outage or permission error (`42501`) -> `503 REGISTRY_UNAVAILABLE` (never disguised as `404`)
   - Cross-registry conflict or school route targeting `curriculum-server` -> `500 INVALID_ROUTING_CONFIGURATION`
   - Suspended domain -> `403 DOMAIN_SUSPENDED`
   - Unverified DNS/TLS -> `403 DOMAIN_UNVERIFIED` / `403 TLS_UNVERIFIED`
   - Spoofed `x-tenant-id` header mismatch -> `403 TENANT_HEADER_MISMATCH`

---

## 3. Registrar Integration Architecture & Capability Matrix

Registrar authority is strictly decoupled from DNS zone hosting authority. Cloudflare is **never** the default provider.

| Provider ID | Official API Verified | Domain Availability | Domain Registration | DNS Zone Read | DNS Zone Write | NS Inspection | NS Update (Explicit Auth) | Sandbox | Status |
|---|---|---|---|---|---|---|---|---|---|
| `go54` (WhoGoHost) | **Yes** (`https://api-docs.go54.com`) | Yes | Yes | Yes* | Yes* | Yes | Yes | Yes | Implemented in code + tested with mocks; **pending sandbox & production credentials** |
| `go45` | **No** | No | No | No | No | No | No | No | Explicitly fail-closed (`PROVIDER_API_UNVERIFIED`, HTTP 501). No verified public Go45 registrar API exists. |
| `external_dns` | N/A (Manual) | No | No | No | No | No | No | N/A | Implemented in code + tested with mocks (manual TXT/CNAME instructions + independent public verification) |
| `google_cloud_domains` | Yes | Yes | Yes | Yes | Yes | Yes | No | No | Implemented in code + tested with mocks |
| `cloudflare` | Yes | Yes | No | Yes | Yes | Yes | No | No | Optional explicit opt-in only; tested with mocks |
| `namecheap` | Yes | Yes | No | No | Yes | No | No | Yes | Optional explicit opt-in only; tested with mocks |

*\*GO54 DNS zone read/write requires the WHMCS DNS Management addon on the domain and GO54-hosted nameservers. Authentication uses UTC-hour HMAC-SHA256 (`token = base64(hmac_sha256(key = "<email>:<yy-mm-dd HH>", data = "<apiKey>"))`) with credentials injected exclusively from Secret Manager / SCME.*

---

## 4. DNS Record Execution Flow & Five-State Model

`DnsExecutionService` (`server/domains/dnsExecutionService.ts`) separates five distinct states and never conflates provider execution with public DNS propagation:

1. **`desiredState`**: `valid` | `invalid_target` (validates ingress CNAME allowlist & approved ingress IP allowlist + SSRF safety before calling any provider).
2. **`providerExecutionState`**: `not_started` | `executed` | `manual_dns_required` | `conflict_blocked` | `provider_unavailable` | `failed`.
3. **`publicDnsObservedState`**: `pending_propagation` | `propagated` | `mismatch` | `lookup_failed`.
4. **`ownershipVerificationState`**: `pending` | `verified` | `failed`.
5. **`destinationVerificationState`**: `pending` | `verified` | `ssrf_blocked` | `mismatch` | `failed`.

**Non-Destructive Safety Controls:**
- Reads existing zone records before writing.
- Refuses to overwrite conflicting `CNAME`, `A`, or `AAAA` records (`DNS_RECORD_CONFLICT`).
- Preserves all unrelated zone records (`MX`, `SPF`, `DKIM`, `DMARC`, other subdomains).
- Never changes nameservers automatically (`NAMESERVER_CHANGE_UNAUTHORIZED` unless explicit separate `approvalId` + `authorizedBy` + `explicitOptIn: true` is supplied).
- Confirms written records by reading back the provider zone.

---

## 5. Trusted Backend DNS + TLS + HTTPS Verification & Security Controls

`TrustedDomainVerificationService` (`server/domains/domainVerificationService.ts`) is the **single unified verifier** used by `CustomDomainService`, `CS-IIME` (`NodeDnsTlsVerifier`), `FeatureProvisioningOrchestrator`, and `DomainLifecycleService`.

- **Caller-Asserted TLS Eliminated**: `CustomDomainService.recordTlsVerification()` and `POST /domains/:bindingId/verify-tls` reject any client-supplied `tlsStatus`, `certificateIssuer`, or `tlsExpiresAt` payload with `403 CALLER_ASSERTED_TLS_FORBIDDEN` and write an immutable security audit event.
- **Strict Ingress Destination Validation**: Bare existence of an `A` or `AAAA` record is NEVER accepted. Records must match either an authorized `CNAME` target (`EXPECTED_INGRESS_CNAME_TARGETS`) OR every resolved public IP must exist in `APPROVED_INGRESS_IPS`.
- **SSRF & DNS Rebinding Protection**: Rejects IPv4 loopback (`127.0.0.0/8`), RFC1918 private (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), link-local & cloud metadata (`169.254.0.0/16`, including `169.254.169.254`), CGNAT (`100.64.0.0/10`), multicast, unspecified, IPv6 loopback (`::1`), ULA (`fc00::/7`), link-local (`fe80::/10`), and IPv4-mapped IPv6 (`::ffff:0:0/96`) BEFORE any TLS or HTTPS socket is opened. Connects directly to the verified public IP to defeat DNS rebinding.
- **HTTPS Health Probe Safety**: Disables HTTP redirect following (`3xx` rejected as `HTTPS_HEALTH_REDIRECT_BLOCKED`), validates TLS trust chain + hostname/SAN + validity window + optional revocation check, and produces a SHA-256 `evidenceHash` containing zero private key material.
- **Platform Subdomain Policy**: `{slug}.curriculumflow.com.ng` only; blocks reserved labels (`www`, `api`, `admin`, `auth`, `scme`, `mail`, `ns1`–`ns4`, etc.), nested subdomains, wildcards (`*`), IP literals, IDN homograph/invalid punycode, and any `curriculumserver.com.ng` / `*.curriculumserver.com.ng` hostname.

---

## 6. Production Ingress Target Architecture & Approval-Gated Migration Plan (Remediation H)

### Reconciled Architectural Decision
Two conflicting ingress documents previously existed (direct Cloud Run Domain Mappings in `deploy/CLOUD_RUN_HOSTING_ARCHITECTURE.md` vs Global External Application Load Balancer + Serverless NEGs + Certificate Manager).

- **Current Live State (Preserve Unchanged Until Approved Cutover)**: Cloud Run Domain Mappings currently serve the 4 canonical domains (`curriculumserver.com.ng`, `www.curriculumserver.com.ng`, `curriculumflow.com.ng`, `www.curriculumflow.com.ng`) in `europe-west1`.
- **Authoritative Target Architecture for Scalable Custom School Domains**: **Global External Application Load Balancer (HTTPS) + Regional Serverless NEGs + Google Cloud Certificate Manager (DNS Authorization / Managed Certs) + Cloud Armor**.
  - **Why**: Cloud Run Domain Mappings are preview/beta (`gcloud beta run domain-mappings`), do not scale cleanly to thousands of custom school domains, lack Cloud Armor WAF/DDoS protection, and cannot perform centralized certificate lifecycle governance across shared + dedicated school Cloud Run services.
  - **DNS Target Model**:
    - Subdomains (`portal.school.edu.ng`): `CNAME` to authorized LB/ingress hostname (`EXPECTED_INGRESS_CNAME_TARGETS`).
    - Apex domains (`school.edu.ng`): `A` / `AAAA` strictly matching the reserved global anycast LB IPv4/IPv6 addresses configured in `APPROVED_INGRESS_IPS`.

### Approval-Gated Cutover Plan (ZERO Live Execution Performed)
1. **Phase 0 (Prerequisite)**: Provision global static anycast IPv4/IPv6 addresses, Serverless NEGs for `curriculum-server` and `curriculum-flow`, URL map with strict host-rule separation, Cloud Armor baseline policy, and Certificate Manager maps in `curious-subject-477114-e4` via PIAM-approved Infrastructure-as-Code.
2. **Phase 1 (Canary Validation)**: Attach a non-canonical test hostname (`canary.curriculumflow.com.ng`), verify TLS certificate issuance, `x-curriculum-app` header integrity, and `/healthz` probes.
3. **Phase 2 (School Custom Domain Onboarding)**: Point new school custom domains to the Global External ALB via `APPROVED_INGRESS_IPS` and Certificate Manager DNS authorization.
4. **Phase 3 (Canonical Cutover — Requires Explicit Change Window)**: Issue Certificate Manager certificates for all 4 canonical domains before updating DNS; verify zero-downtime switchover; run `scripts/verify-gcp-domain-separation.sh`; retire legacy Cloud Run domain mappings only after 72 hours of clean LB telemetry.
5. **Rollback**: Retain Cloud Run domain mappings inactive/ready during the 72-hour soak window; revert DNS TTL (300s) back to previous targets if error rate exceeds 0.1%.

---

## 7. Least-Privilege Service Identity, IAM & Secret Management Specification (Remediation I)

> **Important:** Specification and repository-side wiring ONLY. Zero live IAM or Secret Manager mutations were executed.

| Service Account | Scope & Responsibility | Least-Privilege IAM Roles Required | Explicitly Prohibited Permissions |
|---|---|---|---|
| `cs-domain-verifier-sa@curious-subject-477114-e4.iam.gserviceaccount.com` | Read-only public DNS/TLS/HTTPS verification (`TrustedDomainVerificationService`) | `roles/logging.logWriter`, `roles/monitoring.metricWriter` (NO registrar write, NO GCP infra write) | `roles/owner`, `roles/editor`, `roles/dns.admin`, `roles/certificatemanager.editor`, `roles/secretmanager.admin` |
| `cs-dns-executor-sa@curious-subject-477114-e4.iam.gserviceaccount.com` | Idempotent DNS record execution (`DnsExecutionService`) | `roles/dns.admin` scoped strictly to approved managed zones (via IAM Condition), `roles/secretmanager.secretAccessor` scoped strictly to `go54-api-username` & `go54-api-key` | `roles/iam.*`, `roles/run.admin`, `roles/cloudsql.admin`, wildcard secret access |
| `cs-cert-manager-sa@curious-subject-477114-e4.iam.gserviceaccount.com` | Managed TLS provisioning & renewal orchestration | `roles/certificatemanager.editor` scoped to school certificate map, `roles/logging.logWriter` | `roles/dns.admin`, `roles/secretmanager.secretAccessor` on registrar secrets, `roles/run.admin` |
| `cs-routing-control-sa@curious-subject-477114-e4.iam.gserviceaccount.com` | Authoritative CS-TAME routing reads & route updates | Cloud SQL / Postgres least-privilege DB role with `SELECT` on `control_plane.authoritative_domain_routes` and `INSERT/UPDATE` only on route tables | Superuser DB role, `DROP/TRUNCATE`, registrar credentials |
| `cs-school-runtime-sa@curious-subject-477114-e4.iam.gserviceaccount.com` | `curriculum-flow` & dedicated school Cloud Run runtime | Tenant-scoped DB/storage access only | **ZERO** access to registrar secrets, SCME database, Cloud DNS, Certificate Manager, or IAM |

**Secret Manager / SCME Credential Governance:**
- Required Secret Manager secret IDs (never committed to repo or logged):
  - `go54-api-username` -> mapped to `GO54_API_USERNAME`
  - `go54-api-key` -> mapped to `GO54_API_KEY`
  - `go54-api-base-url` -> mapped to `GO54_API_BASE_URL`
  - Optional explicit providers: `cloudflare-api-token`, `namecheap-api-key`, `gcp-domains-access-token`
- Rotation: Rotate GO54 reseller API key every 90 days via dual-version Secret Manager rollout; verify zero plaintext secret leakage in structured logs.

---

## 8. School Provisioning Lifecycle, Failure Recovery, Suspension, Release & Renewal

- **Provisioning Integration (`FeatureProvisioningOrchestrator` Stage 4b)**: Executes `provisionAndVerifyDomain` after Cloud Build deployment. If registrar/DNS/TLS/health verification fails or manual DNS intervention is required, the operation enters a retryable `failed` state with `DOMAIN_MANUAL_INTERVENTION_REQUIRED` / `DOMAIN_DNS_VERIFICATION_FAILED` / `DOMAIN_TLS_VERIFICATION_FAILED` while **preserving all verified database, migration, storage, and application deployment checkpoints**. Retry resumes cleanly without destroying school data.
- **Automated Suspension (`DomainLifecycleService.suspendDomain`)**: Immediately marks CS-TAME route `domainSuspended: true` (`403 DOMAIN_SUSPENDED`), preserves ownership and verification evidence, records actor & reason, deletes `0` DNS records.
- **Secure Release (`DomainLifecycleService.releaseDomain`)**: Verifies tenant + instance ownership, deletes **only** `workflowOwned: true` DNS records (preserving MX/SPF/DMARC/unrelated records), deactivates routing, enforces a 24-hour reclaim cooldown (`DOMAIN_RECLAIM_COOLDOWN_ACTIVE`), and issues a brand-new ownership TXT token for any subsequent claimant.
- **Certificate Renewal Monitoring (`DomainLifecycleService.checkAndRenewCertificates`)**: Monitors expiry within 30 days, triggers renewal hook, independently verifies renewed cert via `TrustedDomainVerificationService`, and emits `CERT_RENEWAL_FAILED` alerts on failure without assuming success.

---

## 9. Explicit Verification & Production Readiness Status Matrix

| Capability Area | Implemented in Code | Tested with Mocks | Verified Against Provider Sandbox | Configured in Production | Independently Verified in Production |
|---|---|---|---|---|---|
| Unified Trusted DNS/TLS/HTTPS Verifier + SSRF/IDN Guards | **YES** | **YES** | N/A | PENDING (`APPROVED_INGRESS_IPS` env) | PENDING |
| Elimination of Caller-Asserted TLS Activation | **YES** | **YES** | N/A | PENDING DEPLOY | PENDING |
| GO54 (WhoGoHost) Verified DomainsReseller Adapter | **YES** | **YES** | **PENDING** (requires reseller sandbox creds) | **NO** (secrets not provisioned) | **NO** |
| Go45 Fail-Closed Unverified Provider Guard | **YES** | **YES** | N/A (no official API exists) | N/A | N/A |
| Idempotent DNS Execution + Conflict & Unrelated-Record Protection | **YES** | **YES** | **PENDING** | **NO** | **NO** |
| Reconciled CS-TAME Routing + DB Outage `503` vs `404` + Migration 089 | **YES** | **YES** (static migration check PASS) | N/A | **NO** (Migration 089 unapplied) | **NO** |
| School Provisioning Domain Gate + Non-Destructive Failure Recovery | **YES** | **YES** | N/A | PENDING DEPLOY | PENDING |
| Automated Suspension, Secure Release & Cert Renewal Monitoring | **YES** | **YES** | **PENDING** | PENDING DEPLOY | PENDING |
| Global External ALB + Serverless NEGs + Certificate Manager Cutover | **DESIGNED & DOCUMENTED** | N/A | N/A | **NO** (approval-gated) | **NO** |
| Least-Privilege Service Accounts & Secret Manager Bindings | **SPECIFIED** | N/A | N/A | **NO** (approval-gated) | **NO** |

### Explicit Remaining Blockers Before Live Production Domain Automation
1. Provision GO54 reseller credentials in GCP Secret Manager and complete live verification against the GO54 sandbox.
2. Obtain PIAM / release approval and apply forward-only Migration `089_domain_provisioning_reconciliation.sql` via the governed release pipeline.
3. Configure `APPROVED_INGRESS_IPS` and `EXPECTED_INGRESS_CNAME_TARGETS` in production runtime configuration.
4. Execute the approval-gated Global External ALB + Serverless NEG + Certificate Manager infrastructure rollout (Phase 0–3) and create the 5 least-privilege service accounts.
5. Deploy updated backend container via Google Cloud Build and run live read-only verification (`scripts/verify-gcp-domain-separation.sh` + canary custom domain end-to-end test).
