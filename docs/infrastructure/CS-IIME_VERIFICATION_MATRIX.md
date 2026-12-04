# CS-IIME Independent Verification Matrix (`CS-PROD-02`)

Every CS-IIME resource mutation is evaluated independently against the original operation specification via a separate read-back API call. Mutation HTTP `200`/`202` alone is NEVER accepted as proof of resource compliance.

| Capability | Mutation Endpoint | Independent Verification Endpoint | Verified Invariants | Drift / Failure State Triggered |
|---|---|---|---|---|
| **1. GCP Project Creation** | `POST cloudresourcemanager/v3/projects` | `GET cloudresourcemanager/v3/projects/{projectId}` | `state === ACTIVE`, `projectId` match, `parent` org/folder match | `VERIFICATION_FAILED` / `DRIFT_DETECTED` |
| **2. Billing Association** | `PUT cloudbilling/v1/projects/{projectId}/billingInfo` | `GET cloudbilling/v1/projects/{projectId}/billingInfo` | `billingEnabled === true`, exact `billingAccountName` match | `DRIFT_DETECTED` |
| **3. IAM Configuration** | `POST cloudresourcemanager/v3/projects/{projectId}:setIamPolicy` | `POST cloudresourcemanager/v3/projects/{projectId}:getIamPolicy` | Requested `member` present under exact `role`; zero forbidden `roles/owner` or `roles/editor` bindings | `DRIFT_DETECTED` |
| **4. Service Account Mgmt** | `POST iam/v1/projects/{projectId}/serviceAccounts` | `GET iam/v1/projects/{projectId}/serviceAccounts/{email}` | HTTP 200, exact email, `uniqueId` present, `disabled !== true` | `VERIFICATION_FAILED` / `DRIFT_DETECTED` |
| **5. API Enablement** | `POST serviceusage/v1/projects/{projectId}/services:batchEnable` | `GET serviceusage/v1/projects/{projectId}/services/{api}` | Every requested API reports `state === ENABLED` | `DRIFT_DETECTED` |
| **6. Cloud SQL Provisioning** | `POST sqladmin/v1/projects/{projectId}/instances` | `GET sqladmin/v1/projects/{projectId}/instances/{instance}` | `state === RUNNABLE`, `databaseVersion === POSTGRES_16`, `region`, `tier`, backup/PITR settings match | `VERIFICATION_FAILED` / `DRIFT_DETECTED` |
| **7. Database Bootstrap** | `POST sqladmin/v1/.../databases` + `.../users` | `GET sqladmin/v1/.../databases/{db}` + `CS-PROD-05` DB readiness probe | Database exists, runtime role connects, `schema_migrations` version & checksums valid | `VERIFICATION_FAILED` |
| **8. Storage Provisioning** | `POST storage/v1/b?project={projectId}` | `GET storage/v1/b/{bucketName}` | Location match, `uniformBucketLevelAccess.enabled === true`, `publicAccessPrevention === enforced` | `DRIFT_DETECTED` |
| **9. VPC Networking** | `POST vpcaccess/v1/projects/{projectId}/locations/{region}/connectors` | `GET vpcaccess/v1/projects/{projectId}/locations/{region}/connectors/{name}` | `state === READY`, exact `network` and `/28` `ipCidrRange` match | `VERIFICATION_FAILED` / `DRIFT_DETECTED` |
| **10. Cloud Run Prereqs** | `PATCH run/v2/projects/{projectId}/locations/{region}/services/{svc}` | `GET run/v2/projects/{projectId}/locations/{region}/services/{svc}` | `terminalCondition.state === CONDITION_SUCCEEDED`, `latestReadyRevision` populated, runtime SA & URI match | `DRIFT_DETECTED` |
| **11. Domain Management** | `POST run/v1/projects/{projectId}/locations/{region}/domainmappings` | `GET run/v1/projects/{projectId}/locations/{region}/domainmappings/{domain}` | `spec.routeName === targetServiceName`, `DomainRoutable === True`, `CertificateProvisioned === True` | `DRIFT_DETECTED` / `VERIFICATION_PENDING` |
| **12. Infra Bootstrap** | Composite child adapters | Independent `getState()` per child resource | 100% of child resources exist and pass compliance checks | `DRIFT_DETECTED` |
| **13. Lifecycle Update** | `PATCH {resourceSelfLink}?updateMask=...` | `GET {resourceSelfLink}` | Every attribute in `updateMask` equals requested patch value | `DRIFT_DETECTED` |
| **14. Authorized Deletion** | `DELETE {resourceSelfLink}` | `GET {resourceSelfLink}` | HTTP `404 NOT_FOUND` or `lifecycleState === DELETE_REQUESTED` | `DRIFT_DETECTED` (resource still exists) |

## SSRF & Secret Redaction Controls
- `GcpRestTransport` strictly restricts outbound HTTP requests to `ALLOWED_GCP_API_HOSTS` (`*.googleapis.com` official API hosts only).
- `stripSensitiveGcpFields` redacts passwords, tokens, private keys, and authorization headers before any verification evidence enters PostgreSQL ledgers or audit trails.
