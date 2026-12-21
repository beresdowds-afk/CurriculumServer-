# Database Security and Recovery Architecture

> **Governing Provider Scope:** **Supabase PostgreSQL** is the primary and default PostgreSQL provider for Curriculum Server and Curriculum Flow. **Google Cloud SQL** is retained as an optional alternative PostgreSQL provider where explicitly configured. See `docs/postgresql-foundation.md` for full provider configuration, Supavisor pooling, and TLS rules.

## 1. Runtime Identities & Permissions
- **Application Runtime Role:** Restricted strictly to DML (`SELECT`, `INSERT`, `UPDATE`, `DELETE`) on authorized tables. Enforced non-owner, `NOSUPERUSER`, `NOBYPASSRLS`.
- **Migration Role:** Separate privileged migration credential used solely inside controlled migration pipelines; never shared with runtime application workloads.
- **Superuser Prohibition:** Superuser roles are prohibited for application runtime connections.

## 2. Multi-Tenant Isolation & Row-Level Security (RLS)
- Tenant isolation is enforced at both the application boundary (verified server-side authorization contexts + parameterized `tenant_id` scoping) and the PostgreSQL engine layer (`ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY`).
- All runtime database access executes inside transaction-local signed contexts (`set_config(..., true)`) to prevent cross-tenant leakage across recycled pooled connections.

## 3. Backup and Recovery Expectations
- **Automated Backups:** Daily automated backups with retention policy enforcement and WAL-based Point-in-Time Recovery (PITR) are required for production databases.
- **High Availability:** Regional HA / managed failover configuration is expected for production deployments.
- **Deletion Protection:** Production database instances must enforce deletion protection against accidental destruction.
