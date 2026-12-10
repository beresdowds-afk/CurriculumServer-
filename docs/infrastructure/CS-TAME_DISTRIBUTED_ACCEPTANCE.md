# CS-TAME Distributed Acceptance Specification (`CS-PROD-08`)

> **Repository**: `beresdowds-afk/CurriculumServer-`  
> **GCP Project**: `curious-subject-477114-e4` (Project Number `797788066041`) | **Region**: `europe-west1`  
> **Live Multi-Replica Cloud Run Acceptance Status**: `NOT EXECUTED` (`BLOCKED BY BILLING`)  
> **Level 2 Local Multi-Replica Simulation Status**: `IMPLEMENTED AND INTEGRATION TESTED` (via `server/cstame/distributedAcceptanceHarness.test.ts` — explicitly NOT a substitute for live Cloud Run acceptance)

---

## 1. Purpose & Separation of Verification Levels

Curriculum Server Tenant Admission & Multi-tenant Engine (**CS-TAME**) enforces distributed concurrency leases, per-tenant fair-queuing (Deficit Round-Robin / DRR), traffic-burst back-pressure, and fail-closed admission across horizontally scaled Cloud Run instances.

To avoid false claims of production readiness, this document strictly separates:

1. **Level 1 (Unit & Contract Tests)** — In-process algorithm and coordinator contract verification (`server/cstame/*.test.ts`).
2. **Level 2 (Local Multi-Replica Simulation Harness)** — Three independent simulated Cloud Run replicas sharing an atomic coordination store (`SharedInMemoryCoordinator`) behind independent per-replica `CircuitBreakingCoordinator` wrappers (`server/cstame/distributedAcceptanceHarness.test.ts`).
3. **Level 3 (Live Multi-Replica Cloud Run Staging Acceptance — `L3-GATE-04`)** — Live deployment of ≥ 3 Cloud Run instances of `unified-backend` in `europe-west1` backed by durable coordination storage (Memorystore for Redis via `RedisRespCoordinator` or Cloud SQL via `PostgresDistributedCoordinator`). **Status: `NOT EXECUTED — BLOCKED BY BILLING`.**

---

## 2. Production Distributed Coordination Backends

| Backend Implementation | Source File | Recommended Production Use | Fail-Closed Behavior |
|---|---|---|---|
| `RedisRespCoordinator` | `server/cstame/distributedCoordinator.ts` | Primary low-latency distributed lease & rate-limit coordination (Memorystore for Redis in `europe-west1`) | Wrapped in `CircuitBreakingCoordinator`; rejects mutating/high-risk admissions when circuit opens |
| `PostgresDistributedCoordinator` | `server/cstame/distributedCoordinator.ts` | Durable PostgreSQL fallback/alternative when Redis is not provisioned | Atomic row-level lease locks & TTL expiration in Cloud SQL |
| `CircuitBreakingCoordinator` | `server/cstame/distributedCoordinator.ts` | Per-replica resilience wrapper around live coordinator | Opens circuit after consecutive store failures; enforces fail-closed admission & auto-recovers after cooldown |
| `SharedInMemoryCoordinator` | `server/cstame/distributedCoordinator.ts` | **Level 2 local simulation ONLY** — rejected in production multi-replica config | N/A (single-process simulation) |

---

## 3. Level 2 Local Multi-Replica Simulation Matrix

Implemented in `server/cstame/distributedAcceptanceHarness.test.ts` with 3 independent simulated replicas (`replica-eu-west1-a`, `replica-eu-west1-b`, `replica-eu-west1-c`):

| Scenario ID | Scenario | Verified Invariants | Level 2 Status |
|---|---|---|---|
| `TAME-SIM-01` | Atomic Lease Contention | Concurrent acquisition across 3 replicas yields exactly 1 lease holder; zero duplicate exclusive worker execution | `IMPLEMENTED AND INTEGRATION TESTED` |
| `TAME-SIM-02` | Lease Renewal & Ownership Check | Active holder extends lease TTL; non-owner renewal is rejected | `IMPLEMENTED AND INTEGRATION TESTED` |
| `TAME-SIM-03` | Worker Crash Expiry & Stale Reaping | Simulated replica crash allows TTL expiry and safe lease takeover by healthy replica | `IMPLEMENTED AND INTEGRATION TESTED` |
| `TAME-SIM-04` | Restart Recovery | Restarted replica re-registers cleanly without corrupting active leases held by peers | `IMPLEMENTED AND INTEGRATION TESTED` |
| `TAME-SIM-05` | Noisy-Neighbour Isolation | One tenant flooding traffic cannot starve well-behaved tenants' admission or concurrency slots | `IMPLEMENTED AND INTEGRATION TESTED` |
| `TAME-SIM-06` | Deficit Round-Robin (DRR) Fairness | Multiple active tenants receive balanced dispatch under sustained contention | `IMPLEMENTED AND INTEGRATION TESTED` |
| `TAME-SIM-07` | Traffic Burst & Back-Pressure | Global saturation triggers deterministic `429` / retry-after shedding instead of cascading failure | `IMPLEMENTED AND INTEGRATION TESTED` |
| `TAME-SIM-08` | Coordination Store Outage & Recovery | Store outage opens per-replica circuit breakers (fail-closed); healthy store restores normal admission cleanly | `IMPLEMENTED AND INTEGRATION TESTED` |

---

## 4. Level 3 Live Multi-Replica Cloud Run Acceptance Specification (`L3-GATE-04`)

**Execution Status**: `NOT EXECUTED` — `BLOCKED BY BILLING` (`GCP_BILLING_RESTORED_VERIFIED` not satisfied).

Once billing is restored and `unified-backend` is deployed to staging in `europe-west1`:

### 4.1 Prerequisites
1. Provision durable coordination backend (`Memorystore for Redis` on Serverless VPC Access connector, OR dedicated Cloud SQL coordination table with confirmed budget in `CLOUD_SQL_CONNECTION_BUDGET.md`).
2. Deploy `unified-backend` to Cloud Run (`europe-west1`) with:
   - `--min-instances=3` (for acceptance drill; ensures ≥ 3 live concurrent replicas)
   - `--max-instances=10` (matches global Cloud SQL connection ceiling)
   - `--concurrency=40`
   - `CS_TAME_COORDINATOR_MODE=redis` (or `postgres`) — explicitly prohibiting in-memory mode.
3. Confirm each live replica reports a unique instance ID via internal readiness headers/metrics.

### 4.2 Mandatory Live Acceptance Drills
1. **Cross-Replica Exclusive Lease Drill**: Fire 50 concurrent trigger requests for the same tenant provisioning/sync lock across the HTTPS load balancer; verify via Cloud Logging that ≥ 2 distinct Cloud Run revision instances received requests and **strictly 1** acquired the exclusive lease.
2. **Replica Termination & Stale Lease Reap Drill**: Acquire a lease on Replica A, terminate/scale-drain Replica A mid-operation without releasing the lease, wait `leaseTtlMs + 2s`, and verify Replica B reaps the expired lease and completes idempotently without duplicate side effects.
3. **Noisy-Neighbour Live Load Drill**: Generate sustained burst traffic (`10x` quota) for Tenant A while sending steady baseline requests for Tenant B and Tenant C; verify Tenant B/C maintain ≥ 99% admission and P95 latency within SLO while Tenant A receives bounded `429` back-pressure.
4. **Coordinator Failure Fail-Closed Drill**: Simulate unreachable Redis/coordination endpoint in staging; verify replicas trip `CircuitBreakingCoordinator`, fail closed on protected mutations, emit structured saturation/outage alerts, and recover automatically when connectivity returns.

### 4.3 Required Evidence for Closure
- Cloud Logging JSON exports proving multi-replica instance IDs participated.
- Execution ledger rows proving zero duplicate side effects under concurrent contention.
- Latency & HTTP status histograms for noisy-neighbour vs well-behaved tenants.
- Sign-off in `GCP_LIVE_ACCEPTANCE_PLAN.md` (`L3-GATE-04`).
