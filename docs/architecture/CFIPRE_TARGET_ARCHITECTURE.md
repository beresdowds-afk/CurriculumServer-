# CFIPRE Target Architecture

## 1. Unified Intelligence & Readiness Execution Chain
CFIPRE establishes a single deterministic provisioning chain over the existing Curriculum Server engines:

```
Customer Request
  → Application Intelligence (M1)
  → 15-Feature + F0 Intelligence (M2)
  → Discovery & Selection (M3: Catalog / Suites / Multi-App / NL)
  → Dependency & Compatibility Intelligence (M4–M5)
  → Template Intelligence (M6)
  → Shared Service Intelligence (M7)
  → Authoritative Readiness & Evidence Freshness (M8)
  → IIAPE Architecture Evaluation (M9)
  → Secret-Free Config Generation (M10)
  → Immutable SHA-256 Provisioning Contract (M11)
  → PIAM Governance Verification (M12 — privileged ops only)
  → Controlled Script & Migration Planning/Execution (M13, Parts 6–7)
  → Deployment, SIRAT & Central IAM Ownership Verification (M14)
  → School Instance Activation & Lifecycle Reconciliation (M15)
```

## 2. Module Ownership & File Architecture
| Module | Responsibility | Implementation |
|---|---|---|
| Shared Contracts | Single authoritative F0–F15 contracts, F15 child capabilities, contracts, scripts, migrations, gates | `packages/shared-types/src/canonicalSchoolFeatureArchitecture.ts`, `packages/shared-types/src/cfipre.ts` |
| Modules 1–6 | Applications, F0–F15 Inventory, Historical F1–F17 Compatibility Manifest, NL Discovery, Dependencies, Conflicts, Templates | `server/cfipre/canonical15FeatureManifest.ts` |
| Modules 7–10 | Shared Services, Independent Feature & F15 Child Readiness, Evidence Freshness, IIAPE Delegation, Secret-Manager-Only Config | `server/cfipre/readinessAndConfigService.ts` |
| Part 6 | Allowlisted Shell Script Execution Registry & Orchestrator | `server/cfipre/scriptExecutionRegistry.ts` |
| Part 7 | Single-Engine PostgreSQL Migration Planner, Target Precedence & Forced-RLS Verification | `server/cfipre/migrationOrchestrationService.ts` |
| Modules 11–15 | Immutable Contracts, PIAM Binding, Activation Gates, CF-HR Audit, Reconciliation | `server/cfipre/provisioningEngine.ts` |
| Part 11 | Additive SQL Migration (`control_plane.cfipre_*`, `production.cfipre_*`) | `src/db/migrations/057_cfipre_unified_intelligence_and_orchestration.sql` |
| Part 12 | Versioned REST API Router (`/api/v1/cfipre/*`) | `server/cfipre/routes.ts` (mounted in `server.ts`) |

## 3. Resource Classification Boundaries
1. **Mandatory Platform Foundations**: `F0 school_instance_iam` (SIRAT) — auto-provisioned for every school application.
2. **School-Owned Reusable Features**: `F1–F15` — strictly isolated tenant data with Forced RLS (`production.*`, `school_finance.*`, `attendance.*`).
3. **Centrally Operated Shared Services**: 10 canonical platform services (`central_iam`, `central_ai_gateway`, `central_curriculum`, `central_textbooks`, `central_messaging`, `central_storage`, `central_payment_connectivity`, `central_custom_domain_whitelabel`, `central_hybrid_edge_sync`, `central_vehicle_tracking`).
4. **External Service Providers**: PSPs, OIDC/Google SSO, messaging carriers — configured via Secret Manager references only.
5. **Infrastructure Resources**: GCP Projects, Cloud SQL, Cloud Run, GCS buckets — governed by IIAPE, PIAM, and allowlisted scripts.
