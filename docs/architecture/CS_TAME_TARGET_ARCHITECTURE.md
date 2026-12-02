# CS-TAME — Target Architecture Specification

- **System Name**: Curriculum Server Traffic Allocation, Management and Enforcement Engine (`CS-TAME`)
- **Authority**: Single authoritative central runtime traffic-governance engine across Curriculum Server, Curriculum Flow, all provisioned school instances (shared and dedicated), Central AI Gateway, shared platform services, and background workers.
- **Architectural Boundary**: CS-TAME governs runtime traffic, quotas, concurrency, fair scheduling, noisy-neighbour isolation, routing decisions, and traffic intelligence. It **never** provisions tenants, changes tenant ownership, or executes GCP infrastructure mutations (all infrastructure expansion recommendations are handed off to **CS-IIME**).

---

## 1. Platform Responsibility Matrix

| Platform Engine | Authoritative Responsibility |
| :--- | :--- |
| **CFIPRE** | Feature requirements, compatibility, provisioning readiness |
| **Provisioning Orchestrator** | Orchestrates when and how provisioning engines execute |
| **Tenant Provisioning Engine** | Registers, bootstraps, and activates school instances |
| **CS-IIME** | Executes infrastructure provisioning, Cloud Run deployment, routing infra, and DB migrations |
| **Central IAM / SIRAT** | Cryptographic authentication, RBAC, session verification, trusted tenant context |
| **Unified Backend** | Central application APIs and shared backend services |
| **Central AI Gateway** | Executes authorized Gemini AI operations, prompt orchestration, usage metering |
| **Curriculum Flow** | Centrally maintained school ERP application source code |
| **Curriculum Server** | Centrally maintained SaaS control-plane source code |
| **CS-TAME** | Authoritative runtime traffic allocation, distributed rate/concurrency enforcement, fair scheduling, noisy-neighbour protection, traffic routing intelligence |

---

## 2. Modular Component Architecture (`server/cstame/`)

1. **Central Traffic Governance Manager (`server/cstame/trafficGovernanceManager.ts`)**:
   - Coordinates policy resolution, distributed rate/concurrency admission, noisy-neighbour evaluation, Express enforcement middleware, and platform/tenant observability summaries.
2. **Policy & Resource Allocation Engine (`server/cstame/policyEngine.ts`)**:
   - Deterministic 5-level inheritance: `platform -> tenant -> application_instance -> service -> capability`.
   - Enforces separation between **Logical Allocation** (entitlement/tier) and **Physical Capacity** (Cloud Run `maxScale × concurrency`, PostgreSQL pool budget, AI provider concurrency cap).
3. **Distributed Coordinator (`server/cstame/distributedCoordinator.ts`)**:
   - `RedisRespCoordinator`: Zero-dependency TCP/TLS RESP2 client with atomic Lua sliding-window rate limits and TTL-protected concurrency leases (ready for GCP Memorystore for Redis).
   - `PostgresDistributedCoordinator`: Durable multi-replica coordination backed by `control_plane.cs_tame_distributed_counters` and `control_plane.cs_tame_concurrency_leases` using advisory transaction locks.
   - `CircuitBreakingCoordinator`: Monitors coordinator health, trips open on consecutive failures, fails closed (`503`) for security-critical operations, and degrades non-critical traffic to a strictly bounded emergency cap (`25%` of quota — never unlimited).
4. **Application Traffic Router (`server/cstame/applicationRouter.ts`)**:
   - Consolidates hostname normalization and authoritative resolution across canonical Curriculum Server (`curriculumserver.com.ng`), canonical Curriculum Flow (`curriculumflow.com.ng`), tenant subdomains (`*.curriculumflow.com.ng`), and verified custom domains (`control_plane.cs_iime_tenant_workload_routes` & `production.custom_domain_bindings`).
   - Fails closed on unknown, unverified, TLS-unverified, inactive, suspended, or forged-header requests.
5. **Fair Workload Priority & Scheduling Manager (`server/cstame/workloadScheduler.ts`)**:
   - Implements all 6 priority classes (`critical > high > normal > standard > background > opportunistic`).
   - Deficit Round-Robin (DRR) fairness across tenants within each priority band, per-tenant max concurrent background jobs, queue depth backpressure, exponential backoff retries, cancellation, and dead-lettering.
6. **Noisy-Neighbour & Overload Engine (`server/cstame/noisyNeighbourEngine.ts`)**:
   - Detects per-tenant frequency floods, concurrency saturation, DB connection exhaustion, long-request storms, error storms, and excessive upload/download payloads.
   - Throttles abusive tenants (`429`/`413`) while preserving full capacity for unaffected schools.
   - Separate platform-wide emergency shedding protects `critical` workloads when physical saturation exceeds threshold.
7. **Traffic Intelligence & Forecasting Engine (`server/cstame/trafficIntelligence.ts`)**:
   - Measures real runtime P50/P95/P99 latency, throughput, error rates, queue depth, DB/Cloud Run saturation, peak-hour UTC buckets, exam-period surge projections, and outlier anomalies.
   - Emits strictly advisory `CS_IIME` expansion recommendations requiring human approval.

---

## 3. Canonical 5-Dimension Enforcement Key

Every traffic decision is keyed deterministically by:
```text
<platform_id>:<tenant_id>:<application_instance_id>:<service_id>:<capability_id>
```
This guarantees:
- Multiple application instances of one school have independent, configurable allocations.
- Multiple schools sharing one Cloud Run deployment (`curriculum-flow`) never share or leak quota buckets.
- Dedicated school deployments (`dedicated_cloud_run_shared_project`, `dedicated_gcp_project`) remain visible to and governed by the exact same central policy engine.
- Platform control-plane operations (`platform-control-plane`) retain protected reserved capacity.
