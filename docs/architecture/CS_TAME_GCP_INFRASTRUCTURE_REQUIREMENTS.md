# CS-TAME — Google Cloud Infrastructure & IAM Requirements

- **GCP Project**: `curious-subject-477114-e4`
- **Primary Region**: `europe-west1`
- **Infrastructure Execution Authority**: **CS-IIME** (CS-TAME emits recommendations only; no live GCP resources were created or modified during this implementation).

---

## 1. Existing GCP Infrastructure Reused

| Resource | Current Manifest / Configuration | CS-TAME Integration |
| :--- | :--- | :--- |
| Cloud Run `curriculum-flow` | `minScale: 1`, `maxScale: 50`, `containerConcurrency: 100`, SA `curriculum-flow-runtime@...` | Physical capacity ceiling (`5,000` concurrent requests) imported into `buildPhysicalCapacityBaseline()`. |
| Cloud Run `curriculum-server` | `minScale: 1`, `maxScale: 20`, `containerConcurrency: 80`, SA `curriculum-server-runtime@...` | Control-plane traffic isolated under `platform-control-plane` critical priority with reserved capacity. |
| Cloud SQL PostgreSQL (`curriculum_platform`) | Existing runtime DB role (non-superuser, `NOBYPASSRLS`) | Immediately provides durable multi-replica distributed coordination (`PostgresDistributedCoordinator`) via Migration 060 without waiting for Redis VPC setup. |
| GitHub Actions WIF (`curriculum-ci-deployer`) | Existing keyless OIDC WIF | Preserved untouched; zero long-lived keys or refresh tokens introduced. |

---

## 2. Recommended New GCP Infrastructure (Operator-Approved via CS-IIME)

### 2.1 Memorystore for Redis (Recommended for High-Concurrency Production Scale)
- **Exact Resource**: Google Cloud Memorystore for Redis (Standard Tier HA, `1 GB` initial capacity, TLS enabled) in `europe-west1` + Serverless VPC Access Connector (or Direct VPC Egress) attached to `curriculum-server` and `curriculum-flow`.
- **Why Existing Infrastructure Alone Is Insufficient at High Scale**: PostgreSQL handles durable policies, audit logs, and low-to-medium multi-replica rate limits reliably, but sub-millisecond high-frequency sliding-window counters across 50 Cloud Run replicas during simultaneous school CBT exams should offload hot-path atomic counter traffic from Cloud SQL.
- **Owning Service Account**: Provisioned via CS-IIME Path B (`curriculum-ci-deployer` / privileged infra SA); runtime access uses `CSTAME_REDIS_URL` stored in Secret Manager (`roles/secretmanager.secretAccessor` scoped strictly to the single secret resource for existing runtime SAs `curriculum-server-runtime` and `curriculum-flow-runtime`).
- **Permission Duration**: Provisioning IAM is temporary/CI-scoped via PIAM + GitHub Environment approval; Secret Manager secret-accessor binding is permanent and resource-scoped.
- **Cost & Operational Implication**: ~$50–$90/month for Standard HA 1 GB in `europe-west1`; eliminates DB lock contention during exam peaks.
- **Verification Procedure**: Set `CSTAME_REDIS_URL` in staging, run `GET /api/v1/server/admin/traffic/health` and verify `coordinator.backend === "redis"` and `coordinator.reachable === true`, then execute multi-replica burst test across 2+ Cloud Run revisions.

### 2.2 Cloud Armor Edge Security Policy (Complementary Edge Protection)
- **Exact Resource**: Google Cloud Armor Security Policy attached to the Global External Application Load Balancer backend services (`curriculum-server` & `curriculum-flow` Serverless NEGs).
- **Why Required**: Cloud Armor stops volumetric L7 DDoS, bot floods, and abusive IPs at Google's edge before requests consume Cloud Run instances; CS-TAME enforces application-aware per-tenant/per-instance quotas inside the backend.
- **Owning Service Account & Permissions**: Provisioned via CS-IIME Path B with `compute.securityPolicies.*` scoped strictly to the project; **zero** Cloud Armor permissions granted to runtime Cloud Run service accounts.
- **Verification Procedure**: Confirm `gcloud compute security-policies describe` shows active rate-based IP ban rule and OWASP CRS rules without breaking legitimate school NAT gateways.

### 2.3 Cloud Monitoring Dashboards & Alerting Policies
- **Exact Resource**: Cloud Monitoring dashboard + alert policies consuming CS-TAME structured logs and Cloud Run / Cloud SQL utilization metrics (`platform_overload`, `coordinator_degraded`, `noisy_neighbour_detected`, DB pool > 80%).
- **Verification Procedure**: Verify synthetic alert delivery in staging before production cutover.
