# IIAPE and Versioned Instance Architecture Profiles

## 1. Intelligent Instance Architecture & Provisioning Engine (IIAPE)
IIAPE analyses customer requirements (student capacity, user count, concurrency, data retention, compliance, and budget) to recommend optimal deployment topologies:
1. **Shared Application Infrastructure**: Multi-tenant shared Cloud Run service for micro-schools and low-density academies.
2. **Dedicated Cloud Run Service**: Isolated container deployment for mid-tier colleges.
3. **Dedicated GCP Project**: Sovereign project provisioning for school groups and large university foundations.
4. **Database Provider & Isolation Topologies**:
   - **Supabase PostgreSQL (Primary Shared Database Provider — Default):** Required for shared platform data and shared school database arrangements, explicitly distinguishing **shared-schema isolation**, **separate databases**, and **separate Supabase projects**.
   - **Google Cloud SQL (Standalone Database Provider — Retained Alternative):** Retained for standalone or dedicated database deployments (such as customer-owned GCP projects, independent deployments, or other approved standalone database arrangements). Cloud SQL must **not** be provisioned automatically for any school or deployment assigned to Supabase.
5. **Hybrid Architecture**: Edge node synchronization combined with central cloud control.

IIAPE strictly separates **recommendations** from **human-approved deployment decisions**, and policy alignment here does not by itself imply that every target isolation topology is operationally deployed in live infrastructure.

## 2. Versioned Instance Architecture Profiles
Every provisioned instance is governed by an authoritative JSON/PostgreSQL architecture profile (`InstanceArchitectureProfile`) capturing:
- Customer & Organisation reference IDs.
- Instance type & application family.
- Enabled feature entitlements & bundles.
- GCP project and resource identifiers (where applicable).
- **Database provider, isolation arrangement, and ownership record** (explicitly identifying `Supabase` vs `Google Cloud SQL`, the approved isolation model — shared-schema isolation, separate database, separate Supabase project, or standalone Cloud SQL — and database ownership).
- Storage strategy.
- Security & IAM boundary rules.
- Complete approval history and version changelog.
