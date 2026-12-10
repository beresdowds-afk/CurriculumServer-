# CFIPRE Database Schema (`057_cfipre_unified_intelligence_and_orchestration.sql`)

Migration `057` is strictly additive and preserves `001`–`056` untouched. It reuses `control_plane.schema_migrations` for SQL migration history and adds only missing CFIPRE intelligence, script execution, migration execution evidence, and tenant contract/run persistence.

## Table Inventory, Constraints & RLS Boundaries
| Schema & Table | Purpose | Primary Key | Foreign Keys / Uniques | RLS & Boundary | Retention & Audit |
|---|---|---|---|---|---|
| `control_plane.cfipre_application_definitions` | Canonical application definitions & compatibility | `application_id` | — | Control-plane only (`ENABLE` + `FORCE RLS`) | Permanent registry |
| `control_plane.cfipre_feature_definitions` | F0 + F1–F15 canonical definitions & sub-capabilities | `feature_id` | FK `owning_application_id`, UNIQUE `feature_code` | Control-plane only (`ENABLE` + `FORCE RLS`) | Permanent registry |
| `control_plane.cfipre_feature_aliases` | F1–F17 legacy alias & migration policy map | `alias_id` | FK `canonical_feature_id` | Control-plane only (`ENABLE` + `FORCE RLS`) | Permanent audit |
| `control_plane.cfipre_engine_registry` | Owning engine capability registry | `engine_id` | — | Control-plane only (`ENABLE` + `FORCE RLS`) | Permanent registry |
| `control_plane.cfipre_feature_migration_mappings` | Feature/sub-capability -> SQL migration version map | `id (UUID)` | FK `feature_id`, UNIQUE `(feature_id, child_capability_id, migration_version)` | Control-plane only (`ENABLE` + `FORCE RLS`) | Permanent registry |
| `control_plane.cfipre_script_registry` | Allowlisted shell scripts, versions, SHA-256 checksums | `script_id` | UNIQUE `repository_path` | Control-plane only (`ENABLE` + `FORCE RLS`) | Permanent registry |
| `control_plane.cfipre_feature_script_mappings` | Feature -> approved script execution phase map | `id (UUID)` | FK `feature_id`, FK `script_id`, UNIQUE `(feature_id, script_id, execution_phase)` | Control-plane only (`ENABLE` + `FORCE RLS`) | Permanent registry |
| `control_plane.cfipre_script_executions` | Durable script execution runs, redacted output & verification | `execution_id` | FK `script_id`, UNIQUE `idempotency_key` | Control-plane only (`ENABLE` + `FORCE RLS`) | Immutable evidence, 7y retention |
| `control_plane.cfipre_migration_executions` | Migration plan execution evidence & Forced-RLS status | `execution_id` | UNIQUE `idempotency_key` | Control-plane only (`ENABLE` + `FORCE RLS`) | Immutable evidence, 7y retention |
| `production.cfipre_readiness_assessments` | Tenant readiness evaluations, evidence hashes & blockers | `assessment_id` | Index `(tenant_id, evaluated_at DESC)` | Tenant + Control-plane Forced RLS (`tenant_id = app.current_tenant_id`) | Immutable audit, 7y retention |
| `production.cfipre_provisioning_contracts` | Immutable versioned SHA-256 provisioning contracts | `contract_id` | FK `readiness_assessment_id`, UNIQUE `contract_hash`, UNIQUE `(request_id, contract_version)` | Tenant + Control-plane Forced RLS | Immutable legal/governance record |
| `production.cfipre_provisioning_runs` | Durable execution runs, steps, PIAM & resource keys | `run_id` | FK `contract_id`, UNIQUE `(tenant_id, idempotency_key, contract_hash)` | Tenant + Control-plane Forced RLS | Immutable audit trail |
