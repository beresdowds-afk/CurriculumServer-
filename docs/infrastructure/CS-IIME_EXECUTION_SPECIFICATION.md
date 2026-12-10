# CS-IIME Infrastructure Execution Specification (`CS-PROD-02`)

- **Authoritative Modules**:
  - `server/csiime/gcpResourceAdapters.ts` (14 official GCP REST adapters + SSRF allowlist + LRO polling + secret redaction)
  - `server/csiime/operationAdapters.ts` (19 concrete operation adapters + registry + dispatcher)
  - `server/csiime/infrastructureExecutionReadiness.ts` (Complete 14-capability specification registry, `GcpVpcNetworkingResourceAdapter`, `GcpDomainMappingResourceAdapter`, `CsIimeGovernedExecutionCoordinator`)
  - `server/csiime/infrastructureRequirementsContract.ts` (Central 11-subsystem declaration contract)
  - `server/csiime/ledgerRepository.ts` (`PostgresCsIimeLedgerRepository` durable PostgreSQL ledger)
- **Current Status**: **IMPLEMENTED AND INTEGRATION TESTED** *(Level 1 & Level 2 verified locally; Level 3 live GCP execution is **BLOCKED BY BILLING**).*

---

## 1. Mandatory Governed Execution Chain
Every infrastructure operation MUST execute strictly in order:

```
Subsystem Declaration (WP-E)
  -> Input Schema & Precondition Validation
  -> Risk & PIAM Authorization Gate (CS-PROD-03)
  -> Durable PostgreSQL Ledger Idempotency Lookup & Lock
  -> Bounded Retry-Wrapped GCP REST Resource Adapter (+ LRO Poll)
  -> Mandatory Independent Post-Execution Read-Back Verification
  -> Durable PostgreSQL Ledger Finalization & Tamper-Evident Audit Chain
  -> Structured Outcome (`VERIFIED` | `VERIFIED_DELETED` | `DRIFT_DETECTED` | `VERIFICATION_FAILED` | `EXECUTION_FAILED`)
```

- **Production Durable Ledger Enforcement**: `CsIimeGovernedExecutionCoordinator` with `requireDurableLedger: true` rejects `InMemoryCsIimeLedgerStore` fail-closed (`DURABLE_LEDGER_REQUIRED`).
- **No Optimistic Success**: HTTP `200`/`202` from a GCP mutation API NEVER marks an operation `VERIFIED`. Every mutation executes an independent `GET` read-back compared against the original operation specification.

## 2. All 14 Supported Infrastructure Capabilities

| # | Capability ID | Operation Name | Risk Tier | Human PIAM Required | Deletion Gate | Retry Policy | Independent Verification |
|---|---|---|---|---|---|---|---|
| 1 | `gcp_project_creation` | `CREATE_PROJECT` | Critical | **YES (Mandatory)** | No | Max 2 (429/503/504) | `GET v3/projects/{projectId}` -> `ACTIVE` & parent match |
| 2 | `billing_association` | `ASSOCIATE_BILLING_ACCOUNT` | Critical | **YES** | No | Max 3 exponential | `GET v1/projects/{projectId}/billingInfo` -> `billingEnabled=true` |
| 3 | `iam_configuration` | `BIND_IAM_ROLE` | High | **YES** | No | Max 3 (ETag RMW) | `POST :getIamPolicy` -> exact member+role, no `roles/owner`/`editor` |
| 4 | `service_account_management` | `CREATE_SERVICE_ACCOUNT` | Medium | Policy-driven (No) | No | Max 3 exponential | `GET serviceAccounts/{email}` -> `disabled=false` & `uniqueId` |
| 5 | `api_enablement` | `ENABLE_PROJECT_APIS` | Low | Policy-driven (No) | No | Max 3 exponential | `GET services/{api}` -> `state=ENABLED` for every API |
| 6 | `cloud_sql_provisioning` | `CREATE_CLOUD_SQL_INSTANCE` | High | **YES** | No | Max 2 (no blind create) | `GET instances/{name}` -> `RUNNABLE`, `POSTGRES_16`, region & tier |
| 7 | `database_bootstrap` | `CREATE_CLOUD_SQL_DATABASE` | Medium | Policy-driven (No) | No | Max 3 exponential | `GET databases/{db}` + CS-PROD-05 migration parity probe |
| 8 | `storage_provisioning` | `PROVISION_STORAGE_BUCKET` | Medium | Policy-driven (No) | No | Max 3 exponential | `GET storage/v1/b/{bucket}` -> UBLA enabled & PAP `enforced` |
| 9 | `networking_configuration` | `CONFIGURE_VPC_NETWORKING` | High | **YES** | No | Max 2 + LRO poll | `GET vpcaccess connectors/{name}` -> `READY`, network & `/28` CIDR |
| 10 | `cloud_run_deployment_prerequisites` | `CONFIGURE_CLOUD_RUN_PREREQUISITES` | High | Policy-driven (No) | No | Max 3 exponential | `GET run v2/services/{name}` -> `latestReadyRevision`, SA & URI |
| 11 | `domain_management` | `CONFIGURE_DOMAIN_MAPPING` | Medium | Policy-driven (No) | No | Max 3 exponential | `GET run v1/domainmappings/{fqdn}` -> `routeName`, TLS & routable |
| 12 | `infrastructure_bootstrap` | `CREATE_REQUIRED_BOOTSTRAP_RESOURCES` | High | **YES** | No | Max 3 per child | Independent read-back of every child resource |
| 13 | `resource_lifecycle_update` | `UPDATE_MANAGED_RESOURCE` | Medium | Policy-driven (No) | No | Max 3 (ETag check) | `GET` verifies every field in `updateMask` matches patch |
| 14 | `authorized_resource_deletion` | `DELETE_MANAGED_RESOURCE` | Critical | **YES (Mandatory)** | **YES (`explicitDeletionAuthorized=true` + reason)** | Max 2 + LRO poll | `GET` confirms HTTP `404` or `DELETE_REQUESTED` |

## 3. Durable PostgreSQL Ledger Schema Guarantees
Backed by `PostgresCsIimeLedgerRepository` (`server/csiime/ledgerRepository.ts`):
- Unique operation execution IDs & idempotency keys preventing duplicate concurrent execution.
- Explicit state transitions (`PLANNED` -> `EXECUTING` -> `VERIFICATION_PENDING` -> `VERIFIED` / `VERIFIED_DELETED` / `DRIFT_DETECTED` / `FAILED`).
- Attempt counters, external GCP resource identifiers, failure diagnostics, recovery state (`RETRY_SAFE`, `RECONCILE_VIA_READBACK`, `MANUAL_ESCALATION_REQUIRED`), verification reports, and SHA-256 hash-chained audit history.
