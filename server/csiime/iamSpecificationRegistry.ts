/**
 * WP-F: Least-Privilege IAM & Service-Account Specification Registry
 *
 * Machine-verifiable IAM governance specification for GCP project
 * `curious-subject-477114-e4` (project number `797788066041`, region `europe-west1`).
 *
 * Strictly software-only preparation — performs ZERO live IAM mutations.
 * Canonical runtime, validation, and Cloud Build deployment identities:
 *  - `cs-frontend-runtime` (Curriculum Server frontend runtime — logging & monitoring only)
 *  - `cf-frontend-runtime` (Curriculum Flow frontend runtime — logging & monitoring only)
 *  - `backend-runtime` (Unified Backend & Central AI Gateway runtime)
 *  - `scme-runtime` (Internal CS-SCME secrets/cryptographic authority runtime)
 *  - `provisioning-agent-runtime` (Provisioning Agent runtime)
 *  - `curriculum-ci-deployer` (Google Cloud Build deployment & privileged execution identity — NO static keys or GitHub Actions WIF dependency)
 *  - `scme-build-validator` (Google Cloud Build read-only validation & governance audit identity)
 *  - `ais-gemini-key-896645ef4fc7445@797788066041` (dedicated Gemini/Vertex AI identity — isolated from frontends)
 *  - Legacy `github-actions-pool` WIF trust binding is RETIRED from active execution authority (pending live GCP IAM removal).
 *  - Legacy `vertex-express` is no longer an active frontend target; pending production detachment & approved retirement.
 */

export interface IamGrantSpecification {
  readonly grantId: string;
  /** 1. Principal (service account or retired WIF principalSet). */
  readonly principal: string;
  /** 2. Purpose. */
  readonly purpose: string;
  /** 3. Exact permissions or narrow predefined role (NEVER roles/owner or roles/editor). */
  readonly exactPermissionsOrRole: string;
  /** 4. Resource scope (narrowest resource level possible). */
  readonly resourceScope: string;
  /** 5. Permanent vs temporary grant classification. */
  readonly grantType: 'permanent' | 'temporary';
  /** 6. Required duration or scheduled quarterly review date. */
  readonly durationOrReviewDate: string;
  /** 7. Exact read-only live verification procedure. */
  readonly verificationProcedure: string;
  /** 8. Removal procedure where temporary (or decommission procedure). */
  readonly removalProcedure: string;
  readonly identityStatus:
    | 'PRESERVED_EXISTING_CANDIDATE'
    | 'CLOUD_BUILD_EXECUTION_SA'
    | 'CLOUD_BUILD_VALIDATION_SA'
    | 'GCP_INFRA_EXECUTION_SA'
    | 'RETIRED_LEGACY_WIF_PENDING_LIVE_CLEANUP'
    | 'FUTURE_PHASE5_PROPOSED';
  readonly liveBindingVerified: false;
}

const PROJECT_ID = 'curious-subject-477114-e4';
const PROJECT_NUM = '797788066041';
const REGION = 'europe-west1';

export const CURRICULUM_INFRA_PROVISIONER_SA =
  `curriculum-infra-provisioner@${PROJECT_ID}.iam.gserviceaccount.com`;
export const CURRICULUM_INFRA_PROVISIONER_PRINCIPAL =
  `serviceAccount:${CURRICULUM_INFRA_PROVISIONER_SA}`;

export const IAM_GRANT_SPECIFICATIONS: readonly IamGrantSpecification[] = [
  // 1a. Canonical Curriculum Server frontend runtime — Cloud Logging
  {
    grantId: 'iam-cs-frontend-logs',
    principal: `serviceAccount:cs-frontend-runtime@${PROJECT_ID}.iam.gserviceaccount.com`,
    purpose: 'Emit structured Cloud Run request/runtime logs for Curriculum Server frontend (zero AI, Cloud SQL, Secret Manager, or infrastructure permissions)',
    exactPermissionsOrRole: 'roles/logging.logWriter',
    resourceScope: `projects/${PROJECT_ID}`,
    grantType: 'permanent',
    durationOrReviewDate: 'Quarterly review (next review: 2027-03-01)',
    verificationProcedure: `gcloud run services describe curriculum-server --region=${REGION} --format="value(spec.template.spec.serviceAccountName)" && gcloud projects get-iam-policy ${PROJECT_ID} --flatten="bindings[].members" --filter="bindings.members:cs-frontend-runtime@ AND bindings.role:roles/logging.logWriter"`,
    removalProcedure: 'N/A (permanent least-privilege frontend telemetry identity)',
    identityStatus: 'PRESERVED_EXISTING_CANDIDATE',
    liveBindingVerified: false
  },
  // 1b. Canonical Curriculum Server frontend runtime — Cloud Monitoring
  {
    grantId: 'iam-cs-frontend-metrics',
    principal: `serviceAccount:cs-frontend-runtime@${PROJECT_ID}.iam.gserviceaccount.com`,
    purpose: 'Emit Cloud Run runtime metrics for Curriculum Server frontend (verified least-privilege frontend boundary)',
    exactPermissionsOrRole: 'roles/monitoring.metricWriter',
    resourceScope: `projects/${PROJECT_ID}`,
    grantType: 'permanent',
    durationOrReviewDate: 'Quarterly review (next review: 2027-03-01)',
    verificationProcedure: `gcloud projects get-iam-policy ${PROJECT_ID} --flatten="bindings[].members" --filter="bindings.members:cs-frontend-runtime@ AND bindings.role:roles/monitoring.metricWriter"`,
    removalProcedure: 'N/A (permanent least-privilege frontend telemetry identity)',
    identityStatus: 'PRESERVED_EXISTING_CANDIDATE',
    liveBindingVerified: false
  },
  // 2a. Canonical Curriculum Flow frontend runtime — Cloud Logging
  {
    grantId: 'iam-cf-frontend-logs',
    principal: `serviceAccount:cf-frontend-runtime@${PROJECT_ID}.iam.gserviceaccount.com`,
    purpose: 'Emit structured Cloud Run runtime logs for Curriculum Flow frontend (zero direct Cloud SQL, AI, or Secret Manager access)',
    exactPermissionsOrRole: 'roles/logging.logWriter',
    resourceScope: `projects/${PROJECT_ID}`,
    grantType: 'permanent',
    durationOrReviewDate: 'Quarterly review (next review: 2027-03-01)',
    verificationProcedure: `gcloud run services describe curriculum-flow --region=${REGION} --format="value(spec.template.spec.serviceAccountName)" && gcloud projects get-iam-policy ${PROJECT_ID} --flatten="bindings[].members" --filter="bindings.members:cf-frontend-runtime@ AND bindings.role:roles/logging.logWriter"`,
    removalProcedure: 'N/A (permanent least-privilege frontend identity)',
    identityStatus: 'PRESERVED_EXISTING_CANDIDATE',
    liveBindingVerified: false
  },
  // 2b. Canonical Curriculum Flow frontend runtime — Cloud Monitoring
  {
    grantId: 'iam-cf-frontend-metrics',
    principal: `serviceAccount:cf-frontend-runtime@${PROJECT_ID}.iam.gserviceaccount.com`,
    purpose: 'Emit Cloud Run runtime metrics for Curriculum Flow frontend (retains existing verified frontend telemetry boundary)',
    exactPermissionsOrRole: 'roles/monitoring.metricWriter',
    resourceScope: `projects/${PROJECT_ID}`,
    grantType: 'permanent',
    durationOrReviewDate: 'Quarterly review (next review: 2027-03-01)',
    verificationProcedure: `gcloud projects get-iam-policy ${PROJECT_ID} --flatten="bindings[].members" --filter="bindings.members:cf-frontend-runtime@ AND bindings.role:roles/monitoring.metricWriter"`,
    removalProcedure: 'N/A (permanent least-privilege frontend identity)',
    identityStatus: 'PRESERVED_EXISTING_CANDIDATE',
    liveBindingVerified: false
  },
  // 3. Preserved Unified Backend runtime — Cloud SQL Client
  {
    grantId: 'iam-backend-cloudsql-client',
    principal: `serviceAccount:backend-runtime@${PROJECT_ID}.iam.gserviceaccount.com`,
    purpose: 'Connect to Cloud SQL primary instance via Cloud SQL Auth Proxy / Unix socket from unified-backend',
    exactPermissionsOrRole: 'roles/cloudsql.client',
    resourceScope: `projects/${PROJECT_ID}/instances/curriculum-postgres-primary`,
    grantType: 'permanent',
    durationOrReviewDate: 'Quarterly review (next review: 2027-03-01)',
    verificationProcedure: `gcloud projects get-iam-policy ${PROJECT_ID} --flatten="bindings[].members" --filter="bindings.members:backend-runtime@ AND bindings.role:roles/cloudsql.client"`,
    removalProcedure: 'Remove binding via gcloud projects remove-iam-policy-binding if unified-backend is decommissioned',
    identityStatus: 'PRESERVED_EXISTING_CANDIDATE',
    liveBindingVerified: false
  },
  // 4. Unified Backend runtime — Per-Secret Accessor (resource-scoped, NOT project-wide)
  {
    grantId: 'iam-backend-secret-accessor',
    principal: `serviceAccount:backend-runtime@${PROJECT_ID}.iam.gserviceaccount.com`,
    purpose: 'Read specific runtime secrets (DATABASE_URL, CONTROL_PLANE_SECRET, PSP_WEBHOOK_SECRETS) at resource scope only (Vertex AI uses keyless SA impersonation, not GEMINI_API_KEY)',
    exactPermissionsOrRole: 'roles/secretmanager.secretAccessor',
    resourceScope: `projects/${PROJECT_ID}/secrets/{DATABASE_URL,CONTROL_PLANE_SECRET,PSP_WEBHOOK_SECRETS}`,
    grantType: 'permanent',
    durationOrReviewDate: 'Quarterly review (next review: 2027-03-01)',
    verificationProcedure: `gcloud secrets get-iam-policy DATABASE_URL --project=${PROJECT_ID}`,
    removalProcedure: 'gcloud secrets remove-iam-policy-binding <SECRET_NAME> --member=serviceAccount:backend-runtime@... --role=roles/secretmanager.secretAccessor',
    identityStatus: 'PRESERVED_EXISTING_CANDIDATE',
    liveBindingVerified: false
  },
  // 5a. Unified Backend runtime — Service-Account Impersonation onto Dedicated Gemini SA (existing permission)
  {
    grantId: 'iam-backend-impersonate-gemini-sa',
    principal: `serviceAccount:backend-runtime@${PROJECT_ID}.iam.gserviceaccount.com`,
    purpose: 'Mint short-lived OAuth access tokens by impersonating the dedicated Gemini service account via IAM Credentials API (existing authorization boundary; backend-runtime holds NO direct Vertex AI role)',
    exactPermissionsOrRole: 'roles/iam.serviceAccountTokenCreator',
    resourceScope: `projects/${PROJECT_NUM}/serviceAccounts/ais-gemini-key-896645ef4fc7445@${PROJECT_NUM}.iam.gserviceaccount.com`,
    grantType: 'permanent',
    durationOrReviewDate: 'Quarterly review (next review: 2027-03-01)',
    verificationProcedure: `gcloud iam service-accounts get-iam-policy ais-gemini-key-896645ef4fc7445@${PROJECT_NUM}.iam.gserviceaccount.com --project=${PROJECT_ID}`,
    removalProcedure: `gcloud iam service-accounts remove-iam-policy-binding ais-gemini-key-896645ef4fc7445@${PROJECT_NUM}.iam.gserviceaccount.com --member=serviceAccount:backend-runtime@${PROJECT_ID}.iam.gserviceaccount.com --role=roles/iam.serviceAccountTokenCreator`,
    identityStatus: 'PRESERVED_EXISTING_CANDIDATE',
    liveBindingVerified: false
  },
  // 5b. Dedicated Gemini Service Account — Vertex AI User (existing impersonated target permission)
  {
    grantId: 'iam-gemini-sa-vertex-ai-user',
    principal: `serviceAccount:ais-gemini-key-896645ef4fc7445@${PROJECT_NUM}.iam.gserviceaccount.com`,
    purpose: 'Invoke Vertex AI / Gemini models exclusively as the impersonated target identity for unified-backend (never attached as a Cloud Run runtime SA or used by frontends)',
    exactPermissionsOrRole: 'roles/aiplatform.user',
    resourceScope: `projects/${PROJECT_ID}/locations/${REGION}`,
    grantType: 'permanent',
    durationOrReviewDate: 'Quarterly review (next review: 2027-03-01)',
    verificationProcedure: `gcloud projects get-iam-policy ${PROJECT_ID} --flatten="bindings[].members" --filter="bindings.members:ais-gemini-key-896645ef4fc7445@ AND bindings.role:roles/aiplatform.user"`,
    removalProcedure: `gcloud projects remove-iam-policy-binding ${PROJECT_ID} --member=serviceAccount:ais-gemini-key-896645ef4fc7445@${PROJECT_NUM}.iam.gserviceaccount.com --role=roles/aiplatform.user`,
    identityStatus: 'PRESERVED_EXISTING_CANDIDATE',
    liveBindingVerified: false
  },
  {
    grantId: 'iam-backend-storage-object-user',
    principal: `serviceAccount:backend-runtime@${PROJECT_ID}.iam.gserviceaccount.com`,
    purpose: 'Read/write tenant-prefixed objects in dedicated Curriculum Server storage bucket (bucket-level scope only)',
    exactPermissionsOrRole: 'roles/storage.objectUser',
    resourceScope: `projects/_/buckets/curriculum-server-assets-${PROJECT_ID}`,
    grantType: 'permanent',
    durationOrReviewDate: 'Quarterly review (next review: 2027-03-01)',
    verificationProcedure: `gcloud storage buckets get-iam-policy gs://curriculum-server-assets-${PROJECT_ID}`,
    removalProcedure: `gcloud storage buckets remove-iam-policy-binding gs://curriculum-server-assets-${PROJECT_ID} --member=serviceAccount:backend-runtime@${PROJECT_ID}.iam.gserviceaccount.com --role=roles/storage.objectUser`,
    identityStatus: 'PRESERVED_EXISTING_CANDIDATE',
    liveBindingVerified: false
  },
  // 6. RETIRED Legacy GitHub Actions WIF Trust Binding (tracked strictly for live GCP IAM removal)
  {
    grantId: 'iam-ci-wif-federation-trust',
    principal: `principalSet://iam.googleapis.com/projects/${PROJECT_NUM}/locations/global/workloadIdentityPools/github-actions-pool/attribute.repository/beresdowds-afk/CurriculumServer-`,
    purpose: 'RETIRED LEGACY BINDING — GitHub Actions CI/CD execution is permanently retired in favor of Google Cloud Build; tracked solely for controlled live GCP IAM binding removal and WIF pool/provider decommissioning',
    exactPermissionsOrRole: 'roles/iam.workloadIdentityUser',
    resourceScope: `projects/${PROJECT_ID}/serviceAccounts/curriculum-ci-deployer@${PROJECT_ID}.iam.gserviceaccount.com`,
    grantType: 'temporary',
    durationOrReviewDate: 'Retired from active execution — remove live GCP IAM binding and disable/delete github-actions-provider/github-actions-pool after operator Cloud Build cutover sign-off',
    verificationProcedure: `gcloud iam service-accounts get-iam-policy curriculum-ci-deployer@${PROJECT_ID}.iam.gserviceaccount.com --project=${PROJECT_ID} && gcloud iam workload-identity-pools providers describe github-actions-provider --workload-identity-pool=github-actions-pool --location=global --project=${PROJECT_ID}`,
    removalProcedure: `gcloud iam service-accounts remove-iam-policy-binding curriculum-ci-deployer@${PROJECT_ID}.iam.gserviceaccount.com --member="principalSet://iam.googleapis.com/projects/${PROJECT_NUM}/locations/global/workloadIdentityPools/github-actions-pool/attribute.repository/beresdowds-afk/CurriculumServer-" --role=roles/iam.workloadIdentityUser --project=${PROJECT_ID} && gcloud iam workload-identity-pools providers delete github-actions-provider --workload-identity-pool=github-actions-pool --location=global --project=${PROJECT_ID}`,
    identityStatus: 'RETIRED_LEGACY_WIF_PENDING_LIVE_CLEANUP',
    liveBindingVerified: false
  },
  // 7. Google Cloud Build Deployer — Artifact Registry Writer (repository-scoped; canonical curriculum-registry)
  {
    grantId: 'iam-ci-artifact-registry-writer',
    principal: `serviceAccount:curriculum-ci-deployer@${PROJECT_ID}.iam.gserviceaccount.com`,
    purpose: 'Push immutable SHA-256 container images from Google Cloud Build to the canonical Curriculum Server Artifact Registry repository (curriculum-registry)',
    exactPermissionsOrRole: 'roles/artifactregistry.writer',
    resourceScope: `projects/${PROJECT_ID}/locations/${REGION}/repositories/curriculum-registry`,
    grantType: 'permanent',
    durationOrReviewDate: 'Quarterly review (next review: 2027-03-01)',
    verificationProcedure: `gcloud artifacts repositories get-iam-policy curriculum-registry --location=${REGION} --project=${PROJECT_ID}`,
    removalProcedure: `gcloud artifacts repositories remove-iam-policy-binding curriculum-registry --location=${REGION} --member=serviceAccount:curriculum-ci-deployer@${PROJECT_ID}.iam.gserviceaccount.com --role=roles/artifactregistry.writer`,
    identityStatus: 'CLOUD_BUILD_EXECUTION_SA',
    liveBindingVerified: false
  },
  // 8. Google Cloud Build Deployer — Cloud Run Developer (service-scoped including internal curriculum-scme)
  {
    grantId: 'iam-ci-cloudrun-developer',
    principal: `serviceAccount:curriculum-ci-deployer@${PROJECT_ID}.iam.gserviceaccount.com`,
    purpose: 'Deploy revisions from Google Cloud Build strictly to curriculum-server, curriculum-flow, unified-backend, and internal curriculum-scme Cloud Run services',
    exactPermissionsOrRole: 'roles/run.developer',
    resourceScope: `projects/${PROJECT_ID}/locations/${REGION}/services/{curriculum-server,curriculum-flow,unified-backend,curriculum-scme}`,
    grantType: 'permanent',
    durationOrReviewDate: 'Quarterly review (next review: 2027-03-01)',
    verificationProcedure: `gcloud run services get-iam-policy curriculum-scme --region=${REGION} --project=${PROJECT_ID}`,
    removalProcedure: `gcloud run services remove-iam-policy-binding <SERVICE> --region=${REGION} --member=serviceAccount:curriculum-ci-deployer@${PROJECT_ID}.iam.gserviceaccount.com --role=roles/run.developer`,
    identityStatus: 'CLOUD_BUILD_EXECUTION_SA',
    liveBindingVerified: false
  },
  // 9. Google Cloud Build Deployer — Narrow actAs ONLY on canonical runtime service accounts (including scme-runtime)
  {
    grantId: 'iam-ci-actas-runtime-sas',
    principal: `serviceAccount:curriculum-ci-deployer@${PROJECT_ID}.iam.gserviceaccount.com`,
    purpose: 'Attach canonical runtime service accounts during Google Cloud Build Cloud Run deployment (scoped strictly to individual target runtime SAs, NEVER project-wide)',
    exactPermissionsOrRole: 'roles/iam.serviceAccountUser',
    resourceScope: `projects/${PROJECT_ID}/serviceAccounts/{cs-frontend-runtime,cf-frontend-runtime,backend-runtime,scme-runtime}@${PROJECT_ID}.iam.gserviceaccount.com`,
    grantType: 'permanent',
    durationOrReviewDate: 'Quarterly review (next review: 2027-03-01)',
    verificationProcedure: `for sa in cs-frontend-runtime cf-frontend-runtime backend-runtime scme-runtime; do gcloud iam service-accounts get-iam-policy "\${sa}@${PROJECT_ID}.iam.gserviceaccount.com" --project=${PROJECT_ID}; done`,
    removalProcedure: `gcloud iam service-accounts remove-iam-policy-binding <RUNTIME_SA> --member=serviceAccount:curriculum-ci-deployer@${PROJECT_ID}.iam.gserviceaccount.com --role=roles/iam.serviceAccountUser`,
    identityStatus: 'CLOUD_BUILD_EXECUTION_SA',
    liveBindingVerified: false
  },
  // 9a. Google Cloud Build Read-Only Validator — Logs Writer ONLY (zero deployment or secret-read authority)
  {
    grantId: 'iam-cb-scme-build-validator-logs',
    principal: `serviceAccount:scme-build-validator@${PROJECT_ID}.iam.gserviceaccount.com`,
    purpose: 'Execute read-only Google Cloud Build validation, CI tests, and shell-script governance audits (zero Cloud Run deploy, zero Secret Manager read, zero IAM write)',
    exactPermissionsOrRole: 'roles/logging.logWriter',
    resourceScope: `projects/${PROJECT_ID}`,
    grantType: 'permanent',
    durationOrReviewDate: 'Quarterly review (next review: 2027-03-01)',
    verificationProcedure: `gcloud projects get-iam-policy ${PROJECT_ID} --flatten="bindings[].members" --filter="bindings.members:scme-build-validator@"`,
    removalProcedure: `gcloud projects remove-iam-policy-binding ${PROJECT_ID} --member=serviceAccount:scme-build-validator@${PROJECT_ID}.iam.gserviceaccount.com --role=roles/logging.logWriter`,
    identityStatus: 'CLOUD_BUILD_VALIDATION_SA',
    liveBindingVerified: false
  },
  // 9b. Unified Backend -> Internal SCME Cloud Run Invoker (service-scoped)
  {
    grantId: 'iam-backend-invoke-scme',
    principal: `serviceAccount:backend-runtime@${PROJECT_ID}.iam.gserviceaccount.com`,
    purpose: 'Allow unified-backend to invoke internal-only curriculum-scme via authenticated Google OIDC ID tokens',
    exactPermissionsOrRole: 'roles/run.invoker',
    resourceScope: `projects/${PROJECT_ID}/locations/${REGION}/services/curriculum-scme`,
    grantType: 'permanent',
    durationOrReviewDate: 'Quarterly review (next review: 2027-03-01)',
    verificationProcedure: `gcloud run services get-iam-policy curriculum-scme --region=${REGION} --project=${PROJECT_ID}`,
    removalProcedure: `gcloud run services remove-iam-policy-binding curriculum-scme --region=${REGION} --member=serviceAccount:backend-runtime@${PROJECT_ID}.iam.gserviceaccount.com --role=roles/run.invoker`,
    identityStatus: 'FUTURE_PHASE5_PROPOSED',
    liveBindingVerified: false
  },
  // 9c. SCME Runtime — Resource-Scoped Cloud KMS Master Key Encrypt/Decrypt ONLY (zero audit-signing key access)
  {
    grantId: 'iam-scme-kms-encrypter-decrypter',
    principal: `serviceAccount:scme-runtime@${PROJECT_ID}.iam.gserviceaccount.com`,
    purpose: 'Envelope-wrap and unwrap SCME per-secret DEKs using curriculum-scme-master-key ONLY (no kms.admin, no central audit-signing key)',
    exactPermissionsOrRole: 'roles/cloudkms.cryptoKeyEncrypterDecrypter',
    resourceScope: `projects/${PROJECT_ID}/locations/${REGION}/keyRings/curriculum-scme-ring/cryptoKeys/curriculum-scme-master-key`,
    grantType: 'permanent',
    durationOrReviewDate: 'Quarterly review (next review: 2027-03-01)',
    verificationProcedure: `gcloud kms keys get-iam-policy curriculum-scme-master-key --keyring=curriculum-scme-ring --location=${REGION} --project=${PROJECT_ID}`,
    removalProcedure: `gcloud kms keys remove-iam-policy-binding curriculum-scme-master-key --keyring=curriculum-scme-ring --location=${REGION} --member=serviceAccount:scme-runtime@${PROJECT_ID}.iam.gserviceaccount.com --role=roles/cloudkms.cryptoKeyEncrypterDecrypter`,
    identityStatus: 'FUTURE_PHASE5_PROPOSED',
    liveBindingVerified: false
  },
  // 10. Temporary Bootstrap / Acceptance Grant (explicitly time-bounded with mandatory removal)
  {
    grantId: 'iam-temp-bootstrap-sql-admin',
    principal: `serviceAccount:infrastructure-deployer@${PROJECT_ID}.iam.gserviceaccount.com`,
    purpose: 'Temporary PIAM-approved Cloud SQL & VPC bootstrap execution window after billing restoration',
    exactPermissionsOrRole: 'roles/cloudsql.admin, roles/vpcaccess.admin (scoped to bootstrap window only)',
    resourceScope: `projects/${PROJECT_ID}`,
    grantType: 'temporary',
    durationOrReviewDate: 'Maximum 4 hours per PIAM-approved change window (auto-expire via IAM Condition request.time)',
    verificationProcedure: `gcloud projects get-iam-policy ${PROJECT_ID} --flatten="bindings[]" --filter="bindings.members:infrastructure-deployer@"`,
    removalProcedure: `Immediately upon bootstrap verification completion (or IAM condition expiry), execute gcloud projects remove-iam-policy-binding ${PROJECT_ID} --member=serviceAccount:infrastructure-deployer@${PROJECT_ID}.iam.gserviceaccount.com --role=<ROLE> and verify absence via get-iam-policy`,
    identityStatus: 'FUTURE_PHASE5_PROPOSED',
    liveBindingVerified: false
  },
  // 11a. Dedicated CS-IIME GCP Infrastructure Execution Identity — Cloud Build & Telemetry Baseline
  {
    grantId: 'iam-infra-provisioner-cloudbuild-editor',
    principal: CURRICULUM_INFRA_PROVISIONER_PRINCIPAL,
    purpose: 'Submit and monitor CS-IIME-authorized infrastructure execution jobs in Google Cloud Build (strictly least-privilege; zero roles/owner, roles/editor, or SCME master key access)',
    exactPermissionsOrRole: 'roles/cloudbuild.builds.editor',
    resourceScope: `projects/${PROJECT_ID}/locations/${REGION}`,
    grantType: 'permanent',
    durationOrReviewDate: 'Quarterly review (next review: 2027-03-01)',
    verificationProcedure: `gcloud projects get-iam-policy ${PROJECT_ID} --flatten="bindings[].members" --filter="bindings.members:${CURRICULUM_INFRA_PROVISIONER_SA} AND bindings.role:roles/cloudbuild.builds.editor"`,
    removalProcedure: `gcloud projects remove-iam-policy-binding ${PROJECT_ID} --member=${CURRICULUM_INFRA_PROVISIONER_PRINCIPAL} --role=roles/cloudbuild.builds.editor`,
    identityStatus: 'GCP_INFRA_EXECUTION_SA',
    liveBindingVerified: false
  },
  // 11b. Dedicated CS-IIME GCP Infrastructure Execution Identity — Read-Only Logging & Monitoring Verification
  {
    grantId: 'iam-infra-provisioner-observability-viewer',
    principal: CURRICULUM_INFRA_PROVISIONER_PRINCIPAL,
    purpose: 'Emit structured CS-IIME execution logs and perform read-only post-execution verification of Cloud Logging sinks and Cloud Monitoring alert policies',
    exactPermissionsOrRole: 'roles/logging.viewer, roles/logging.logWriter, roles/monitoring.viewer',
    resourceScope: `projects/${PROJECT_ID}`,
    grantType: 'permanent',
    durationOrReviewDate: 'Quarterly review (next review: 2027-03-01)',
    verificationProcedure: `gcloud projects get-iam-policy ${PROJECT_ID} --flatten="bindings[].members" --filter="bindings.members:${CURRICULUM_INFRA_PROVISIONER_SA}"`,
    removalProcedure: `gcloud projects remove-iam-policy-binding ${PROJECT_ID} --member=${CURRICULUM_INFRA_PROVISIONER_PRINCIPAL} --role=<ROLE>`,
    identityStatus: 'GCP_INFRA_EXECUTION_SA',
    liveBindingVerified: false
  },
  // 11c. Dedicated CS-IIME GCP Infrastructure Execution Identity — Service Usage & Artifact Registry Scoped Admin
  {
    grantId: 'iam-infra-provisioner-artifact-and-storage-scoped',
    principal: CURRICULUM_INFRA_PROVISIONER_PRINCIPAL,
    purpose: 'Manage approved regional Artifact Registry repositories and governed Cloud Storage buckets via Cloud Build (no raw SCME secret access)',
    exactPermissionsOrRole: 'roles/artifactregistry.admin, roles/storage.admin (resource-scoped to approved repositories/buckets)',
    resourceScope: `projects/${PROJECT_ID}/locations/${REGION}/repositories/*`,
    grantType: 'permanent',
    durationOrReviewDate: 'Quarterly review (next review: 2027-03-01)',
    verificationProcedure: `gcloud projects get-iam-policy ${PROJECT_ID} --flatten="bindings[]" --filter="bindings.members:${CURRICULUM_INFRA_PROVISIONER_SA}"`,
    removalProcedure: `gcloud projects remove-iam-policy-binding ${PROJECT_ID} --member=${CURRICULUM_INFRA_PROVISIONER_PRINCIPAL} --role=<ROLE>`,
    identityStatus: 'GCP_INFRA_EXECUTION_SA',
    liveBindingVerified: false
  },
  // 11d. Dedicated CS-IIME GCP Infrastructure Execution Identity — Secret Manager & KMS Metadata-Only Viewer (SCME Boundary)
  {
    grantId: 'iam-infra-provisioner-scme-metadata-only-viewer',
    principal: CURRICULUM_INFRA_PROVISIONER_PRINCIPAL,
    purpose: 'Inspect Secret Manager container metadata and Cloud KMS keyRing/cryptoKey lifecycle metadata ONLY (strictly zero secretAccessor or cryptoKeyDecrypter; SCME remains sole cryptographic authority)',
    exactPermissionsOrRole: 'roles/secretmanager.viewer, roles/cloudkms.viewer',
    resourceScope: `projects/${PROJECT_ID}`,
    grantType: 'permanent',
    durationOrReviewDate: 'Quarterly review (next review: 2027-03-01)',
    verificationProcedure: `gcloud projects get-iam-policy ${PROJECT_ID} --flatten="bindings[]" --filter="bindings.members:${CURRICULUM_INFRA_PROVISIONER_SA} AND (bindings.role:roles/secretmanager.viewer OR bindings.role:roles/cloudkms.viewer)"`,
    removalProcedure: `gcloud projects remove-iam-policy-binding ${PROJECT_ID} --member=${CURRICULUM_INFRA_PROVISIONER_PRINCIPAL} --role=<ROLE>`,
    identityStatus: 'GCP_INFRA_EXECUTION_SA',
    liveBindingVerified: false
  },
  // 11e. Dedicated CS-IIME GCP Infrastructure Execution Identity — Temporary PIAM-Controlled JIT Cloud SQL & VPC Elevation
  {
    grantId: 'iam-infra-provisioner-jit-standalone-school-sql-vpc',
    principal: CURRICULUM_INFRA_PROVISIONER_PRINCIPAL,
    purpose: 'Temporary PIAM-controlled JIT elevation for standalone school Cloud SQL PostgreSQL and Serverless VPC Access connector provisioning ONLY (never central Curriculum Server Supabase)',
    exactPermissionsOrRole: 'roles/cloudsql.admin, roles/vpcaccess.admin (temporary JIT IAM Condition only)',
    resourceScope: `projects/${PROJECT_ID}/instances/school-*`,
    grantType: 'temporary',
    durationOrReviewDate: 'Maximum 4 hours per PIAM + independent human-approved change window (IAM Condition request.time expiry)',
    verificationProcedure: `gcloud projects get-iam-policy ${PROJECT_ID} --flatten="bindings[]" --filter="bindings.members:${CURRICULUM_INFRA_PROVISIONER_SA} AND bindings.condition:*"`,
    removalProcedure: `Immediately after standalone school post-execution reconciliation (or upon IAM Condition expiry), run gcloud projects remove-iam-policy-binding ${PROJECT_ID} --member=${CURRICULUM_INFRA_PROVISIONER_PRINCIPAL} --role=<ROLE> --condition=... and verify zero remaining conditional bindings`,
    identityStatus: 'GCP_INFRA_EXECUTION_SA',
    liveBindingVerified: false
  },
  // 12a. Dedicated Cloud Run Job Runtime — Payment Provider Provisioner (canonical 24-char SA)
  {
    grantId: 'iam-payment-prov-job-runtime-logs',
    principal: `serviceAccount:payment-prov-job-runtime@${PROJECT_ID}.iam.gserviceaccount.com`,
    purpose: 'Canonical runtime identity for Cloud Run Job curriculum-payment-provider-provisioner (telemetry logging only; zero migration DB, SCME master key, or audit-signing key access; replaces invalid over-length payment-provider-provisioner-runtime)',
    exactPermissionsOrRole: 'roles/logging.logWriter',
    resourceScope: `projects/${PROJECT_ID}`,
    grantType: 'permanent',
    durationOrReviewDate: 'Quarterly review (next review: 2027-03-01)',
    verificationProcedure: `gcloud iam service-accounts describe payment-prov-job-runtime@${PROJECT_ID}.iam.gserviceaccount.com --project=${PROJECT_ID} && gcloud projects get-iam-policy ${PROJECT_ID} --flatten="bindings[].members" --filter="bindings.members:payment-prov-job-runtime@"`,
    removalProcedure: 'Remove binding if curriculum-payment-provider-provisioner job is decommissioned',
    identityStatus: 'PRESERVED_EXISTING_CANDIDATE',
    liveBindingVerified: false
  },
  // 12b. Dedicated Cloud Run Job Deployer — Domain Manager (scoped actAs)
  {
    grantId: 'iam-domain-manager-deployer-actas',
    principal: `serviceAccount:domain-manager-deployer@${PROJECT_ID}.iam.gserviceaccount.com`,
    purpose: 'Dedicated deployer identity for Cloud Run Job curriculum-domain-manager (pending image build, digest pin, and live actAs verification)',
    exactPermissionsOrRole: 'roles/iam.serviceAccountUser',
    resourceScope: `projects/${PROJECT_ID}/serviceAccounts/domain-manager@${PROJECT_ID}.iam.gserviceaccount.com`,
    grantType: 'permanent',
    durationOrReviewDate: 'Quarterly review (next review: 2027-03-01)',
    verificationProcedure: `gcloud iam service-accounts get-iam-policy domain-manager@${PROJECT_ID}.iam.gserviceaccount.com --project=${PROJECT_ID}`,
    removalProcedure: `gcloud iam service-accounts remove-iam-policy-binding domain-manager@${PROJECT_ID}.iam.gserviceaccount.com --member=serviceAccount:domain-manager-deployer@${PROJECT_ID}.iam.gserviceaccount.com --role=roles/iam.serviceAccountUser`,
    identityStatus: 'PRESERVED_EXISTING_CANDIDATE',
    liveBindingVerified: false
  },
  // 12c. Dedicated Cloud Run Job Deployer — Infrastructure Deployer (scoped actAs)
  {
    grantId: 'iam-infra-deployer-deployer-actas',
    principal: `serviceAccount:infra-deployer-deployer@${PROJECT_ID}.iam.gserviceaccount.com`,
    purpose: 'Dedicated deployer identity for Cloud Run Job curriculum-infrastructure-deployer (pending image build, digest pin, and live actAs verification)',
    exactPermissionsOrRole: 'roles/iam.serviceAccountUser',
    resourceScope: `projects/${PROJECT_ID}/serviceAccounts/infrastructure-deployer@${PROJECT_ID}.iam.gserviceaccount.com`,
    grantType: 'permanent',
    durationOrReviewDate: 'Quarterly review (next review: 2027-03-01)',
    verificationProcedure: `gcloud iam service-accounts get-iam-policy infrastructure-deployer@${PROJECT_ID}.iam.gserviceaccount.com --project=${PROJECT_ID}`,
    removalProcedure: `gcloud iam service-accounts remove-iam-policy-binding infrastructure-deployer@${PROJECT_ID}.iam.gserviceaccount.com --member=serviceAccount:infra-deployer-deployer@${PROJECT_ID}.iam.gserviceaccount.com --role=roles/iam.serviceAccountUser`,
    identityStatus: 'PRESERVED_EXISTING_CANDIDATE',
    liveBindingVerified: false
  },
  // 12d. Dedicated Cloud Run Job Deployer — Project Factory (scoped actAs)
  {
    grantId: 'iam-project-factory-deployer-actas',
    principal: `serviceAccount:project-factory-deployer@${PROJECT_ID}.iam.gserviceaccount.com`,
    purpose: 'Dedicated deployer identity for Cloud Run Job curriculum-project-factory (pending image build, digest pin, and live actAs verification)',
    exactPermissionsOrRole: 'roles/iam.serviceAccountUser',
    resourceScope: `projects/${PROJECT_ID}/serviceAccounts/project-factory@${PROJECT_ID}.iam.gserviceaccount.com`,
    grantType: 'permanent',
    durationOrReviewDate: 'Quarterly review (next review: 2027-03-01)',
    verificationProcedure: `gcloud iam service-accounts get-iam-policy project-factory@${PROJECT_ID}.iam.gserviceaccount.com --project=${PROJECT_ID}`,
    removalProcedure: `gcloud iam service-accounts remove-iam-policy-binding project-factory@${PROJECT_ID}.iam.gserviceaccount.com --member=serviceAccount:project-factory-deployer@${PROJECT_ID}.iam.gserviceaccount.com --role=roles/iam.serviceAccountUser`,
    identityStatus: 'PRESERVED_EXISTING_CANDIDATE',
    liveBindingVerified: false
  },
  // 12e. Dedicated Cloud Run Job Deployer — Payment Provider Provisioner (scoped actAs)
  {
    grantId: 'iam-payment-prov-deployer-actas',
    principal: `serviceAccount:payment-prov-deployer@${PROJECT_ID}.iam.gserviceaccount.com`,
    purpose: 'Dedicated deployer identity for Cloud Run Job curriculum-payment-provider-provisioner (pending live actAs verification onto payment-prov-job-runtime, image build, and deploy)',
    exactPermissionsOrRole: 'roles/iam.serviceAccountUser',
    resourceScope: `projects/${PROJECT_ID}/serviceAccounts/payment-prov-job-runtime@${PROJECT_ID}.iam.gserviceaccount.com`,
    grantType: 'permanent',
    durationOrReviewDate: 'Quarterly review (next review: 2027-03-01)',
    verificationProcedure: `gcloud iam service-accounts get-iam-policy payment-prov-job-runtime@${PROJECT_ID}.iam.gserviceaccount.com --project=${PROJECT_ID}`,
    removalProcedure: `gcloud iam service-accounts remove-iam-policy-binding payment-prov-job-runtime@${PROJECT_ID}.iam.gserviceaccount.com --member=serviceAccount:payment-prov-deployer@${PROJECT_ID}.iam.gserviceaccount.com --role=roles/iam.serviceAccountUser`,
    identityStatus: 'PRESERVED_EXISTING_CANDIDATE',
    liveBindingVerified: false
  },
  // 12f. Domain Manager Runtime SA — Strictly Resource-Scoped Secret Manager Access (Control-Plane Durable DB)
  {
    grantId: 'iam-domain-manager-scoped-secrets',
    principal: `serviceAccount:domain-manager@${PROJECT_ID}.iam.gserviceaccount.com`,
    purpose: 'Strictly resource-scoped Secret Manager read access on central runtime DB URL and control-plane HMAC secret for durable custom domain lifecycle persistence (ZERO access to migration DB, SCME secrets, or payment secrets)',
    exactPermissionsOrRole: 'roles/secretmanager.secretAccessor',
    resourceScope: `projects/${PROJECT_ID}/secrets/{curriculum-postgres-runtime-url,curriculum-control-plane-secret}`,
    grantType: 'permanent',
    durationOrReviewDate: 'Quarterly review (next review: 2027-03-01)',
    verificationProcedure: `gcloud secrets get-iam-policy curriculum-postgres-runtime-url --project=${PROJECT_ID} && gcloud secrets get-iam-policy curriculum-control-plane-secret --project=${PROJECT_ID}`,
    removalProcedure: `gcloud secrets remove-iam-policy-binding <SECRET_NAME> --member=serviceAccount:domain-manager@${PROJECT_ID}.iam.gserviceaccount.com --role=roles/secretmanager.secretAccessor --project=${PROJECT_ID}`,
    identityStatus: 'PRESERVED_EXISTING_CANDIDATE',
    liveBindingVerified: false
  },
  // 12g. Infrastructure Deployer Runtime SA — Strictly Resource-Scoped Secret Manager Access (Control-Plane Ledger + PIAM)
  {
    grantId: 'iam-infrastructure-deployer-scoped-secrets',
    principal: `serviceAccount:infrastructure-deployer@${PROJECT_ID}.iam.gserviceaccount.com`,
    purpose: 'Strictly resource-scoped Secret Manager read access on central runtime DB URL, control-plane HMAC secret, and PIAM verification endpoint/token for shared-platform infrastructure execution (ZERO access to migration DB, SCME secrets, or payment secrets)',
    exactPermissionsOrRole: 'roles/secretmanager.secretAccessor',
    resourceScope: `projects/${PROJECT_ID}/secrets/{curriculum-postgres-runtime-url,curriculum-control-plane-secret,curriculum-csiime-piam-verify-endpoint,curriculum-csiime-piam-api-token}`,
    grantType: 'permanent',
    durationOrReviewDate: 'Quarterly review (next review: 2027-03-01)',
    verificationProcedure: `gcloud secrets get-iam-policy curriculum-postgres-runtime-url --project=${PROJECT_ID} && gcloud secrets get-iam-policy curriculum-csiime-piam-api-token --project=${PROJECT_ID}`,
    removalProcedure: `gcloud secrets remove-iam-policy-binding <SECRET_NAME> --member=serviceAccount:infrastructure-deployer@${PROJECT_ID}.iam.gserviceaccount.com --role=roles/secretmanager.secretAccessor --project=${PROJECT_ID}`,
    identityStatus: 'PRESERVED_EXISTING_CANDIDATE',
    liveBindingVerified: false
  },
  // 12h. Project Factory Runtime SA — Strictly Resource-Scoped Secret Manager Access (Control-Plane Ledger + PIAM)
  {
    grantId: 'iam-project-factory-scoped-secrets',
    principal: `serviceAccount:project-factory@${PROJECT_ID}.iam.gserviceaccount.com`,
    purpose: 'Strictly resource-scoped Secret Manager read access on central runtime DB URL, control-plane HMAC secret, and PIAM verification endpoint/token for 20-step standalone school project provisioning (ZERO access to migration DB, SCME secrets, or payment secrets)',
    exactPermissionsOrRole: 'roles/secretmanager.secretAccessor',
    resourceScope: `projects/${PROJECT_ID}/secrets/{curriculum-postgres-runtime-url,curriculum-control-plane-secret,curriculum-csiime-piam-verify-endpoint,curriculum-csiime-piam-api-token}`,
    grantType: 'permanent',
    durationOrReviewDate: 'Quarterly review (next review: 2027-03-01)',
    verificationProcedure: `gcloud secrets get-iam-policy curriculum-postgres-runtime-url --project=${PROJECT_ID} && gcloud secrets get-iam-policy curriculum-csiime-piam-api-token --project=${PROJECT_ID}`,
    removalProcedure: `gcloud secrets remove-iam-policy-binding <SECRET_NAME> --member=serviceAccount:project-factory@${PROJECT_ID}.iam.gserviceaccount.com --role=roles/secretmanager.secretAccessor --project=${PROJECT_ID}`,
    identityStatus: 'PRESERVED_EXISTING_CANDIDATE',
    liveBindingVerified: false
  }
];

/**
 * Parameterized least-privilege IAM template for future per-school provisioning
 * of the reusable `school-payment-provider-runtime` Cloud Run Job.
 *
 * Intentionally NOT instantiated inside `IAM_GRANT_SPECIFICATIONS` because no
 * live per-school service account is provisioned by this repository change and
 * a single shared service account across schools is prohibited.
 */
export const SCHOOL_PAYMENT_RUNTIME_PER_SCHOOL_IAM_TEMPLATE = {
  logicalWorkload: 'school-payment-provider-runtime',
  status: 'TEMPLATE_ONLY_UNPROVISIONED',
  serviceAccountPattern: `pay-rt-<school-slug>@<school-or-platform-project-id>.iam.gserviceaccount.com`,
  credentialBrokerModel: 'SCME_MEDIATED_GOOGLE_SECRET_MANAGER',
  requiredResourceScopedGrants: [
    {
      role: 'roles/secretmanager.secretAccessor',
      resourceScope: 'projects/<PROJECT_ID>/secrets/school-pay-auth-<SCHOOL_SLUG>',
      note: 'Dedicated short-lived runtime execution authorization secret for this school instance only. ZERO direct Secret Manager grants on school PSP secrets (`curriculum-payment-*`), which are brokered exclusively by SCME runtime (`scme-runtime@...`) after 10-factor policy evaluation.'
    },
    {
      role: 'roles/logging.logWriter',
      resourceScope: 'projects/<PROJECT_ID>',
      note: 'Structured secret-redacted operational audit logging.'
    }
  ],
  prohibitedRoles: [
    'roles/owner',
    'roles/editor',
    'roles/iam.securityAdmin',
    'roles/iam.serviceAccountUser',
    'roles/run.admin',
    'roles/secretmanager.admin',
    'roles/secretmanager.secretAccessor (project-wide or on another school secret)',
    'roles/cloudsql.admin',
    'roles/cloudkms.cryptoKeyEncrypterDecrypter'
  ],
  prohibitedSharedIdentities: [
    `payment-prov-job-runtime@${PROJECT_ID}.iam.gserviceaccount.com`,
    `payment-prov-deployer@${PROJECT_ID}.iam.gserviceaccount.com`,
    `curriculum-ci-deployer@${PROJECT_ID}.iam.gserviceaccount.com`,
    `backend-runtime@${PROJECT_ID}.iam.gserviceaccount.com`
  ]
} as const;

export function getIamGrantsForPrincipal(
  principalEmailOrMember: string,
  grants: readonly IamGrantSpecification[] = IAM_GRANT_SPECIFICATIONS
): readonly IamGrantSpecification[] {
  const normalized = (principalEmailOrMember || '').trim().toLowerCase();
  return grants.filter(
    (g) =>
      g.principal.toLowerCase() === normalized ||
      g.principal.toLowerCase() === `serviceaccount:${normalized}`
  );
}

const FORBIDDEN_BROAD_ROLES = ['roles/owner', 'roles/editor', 'roles/iam.securityAdmin', 'roles/aiplatform.admin'];
const FRONTEND_PRINCIPALS = new Set([
  `serviceAccount:cs-frontend-runtime@${PROJECT_ID}.iam.gserviceaccount.com`,
  `serviceAccount:cf-frontend-runtime@${PROJECT_ID}.iam.gserviceaccount.com`
]);
const ALLOWED_FRONTEND_ROLES = new Set([
  'roles/logging.logWriter',
  'roles/monitoring.metricWriter'
]);
const BACKEND_RUNTIME_PRINCIPAL = `serviceAccount:backend-runtime@${PROJECT_ID}.iam.gserviceaccount.com`;
const DEDICATED_GEMINI_AI_PRINCIPAL = `serviceAccount:ais-gemini-key-896645ef4fc7445@${PROJECT_NUM}.iam.gserviceaccount.com`;
const FORBIDDEN_DIRECT_BACKEND_AI_ROLES = new Set([
  'roles/aiplatform.user',
  'roles/aiplatform.admin',
  'roles/aiplatform.expressUser'
]);
const LEGACY_VERTEX_EXPRESS_PRINCIPAL = `serviceAccount:vertex-express@${PROJECT_ID}.iam.gserviceaccount.com`;

export interface IamSpecificationAuditResult {
  readonly valid: boolean;
  readonly grantCount: number;
  readonly permanentGrants: number;
  readonly temporaryGrants: number;
  readonly wifPreserved: boolean;
  readonly activeGithubActionsWifProhibited: boolean;
  readonly cloudBuildAuthoritativeIdentitiesPresent: boolean;
  readonly establishedIdentitiesPreserved: boolean;
  readonly violations: string[];
}

export function validateIamSpecificationRegistry(
  grants: readonly IamGrantSpecification[] = IAM_GRANT_SPECIFICATIONS
): IamSpecificationAuditResult {
  const violations: string[] = [];

  for (const g of grants) {
    for (const forbidden of FORBIDDEN_BROAD_ROLES) {
      if (g.exactPermissionsOrRole.includes(forbidden)) {
        violations.push(`[${g.grantId}] Uses forbidden broad role '${forbidden}'.`);
      }
    }
    if (g.principal === LEGACY_VERTEX_EXPRESS_PRINCIPAL) {
      violations.push(
        `[${g.grantId}] Legacy vertex-express must not hold active runtime grant specifications (migrated to cs-frontend-runtime).`
      );
    }
    if (
      g.principal.includes('workloadIdentityPools/github-actions-pool') &&
      (g.identityStatus !== 'RETIRED_LEGACY_WIF_PENDING_LIVE_CLEANUP' || g.grantType !== 'temporary')
    ) {
      violations.push(
        `[${g.grantId}] Legacy GitHub Actions WIF binding (github-actions-pool) must be classified as RETIRED_LEGACY_WIF_PENDING_LIVE_CLEANUP and temporary with explicit removalProcedure.`
      );
    }
    if (FRONTEND_PRINCIPALS.has(g.principal) && !ALLOWED_FRONTEND_ROLES.has(g.exactPermissionsOrRole)) {
      violations.push(
        `[${g.grantId}] Frontend principal '${g.principal}' is restricted to logging.logWriter and monitoring.metricWriter (found '${g.exactPermissionsOrRole}').`
      );
    }
    if (g.principal === BACKEND_RUNTIME_PRINCIPAL && FORBIDDEN_DIRECT_BACKEND_AI_ROLES.has(g.exactPermissionsOrRole)) {
      violations.push(
        `[${g.grantId}] backend-runtime must use service-account impersonation via roles/iam.serviceAccountTokenCreator onto '${DEDICATED_GEMINI_AI_PRINCIPAL}', not direct '${g.exactPermissionsOrRole}'.`
      );
    }
    if (/refresh_token|client_secret|static_json_key/i.test(g.purpose + g.verificationProcedure)) {
      violations.push(`[${g.grantId}] References forbidden static key or user refresh token.`);
    }
    if (g.grantType === 'temporary' && (!g.removalProcedure || g.removalProcedure.startsWith('N/A'))) {
      violations.push(`[${g.grantId}] Temporary grant MUST define an explicit removalProcedure.`);
    }
    if (!g.principal || !g.purpose || !g.exactPermissionsOrRole || !g.resourceScope || !g.durationOrReviewDate || !g.verificationProcedure) {
      violations.push(`[${g.grantId}] Missing one or more mandatory 8-field IAM specification attributes.`);
    }
  }

  const principals = new Set(grants.map(g => g.principal));
  const activeGithubActionsWifProhibited = !grants.some(
    g =>
      g.principal.includes('workloadIdentityPools/github-actions-pool') &&
      g.identityStatus !== 'RETIRED_LEGACY_WIF_PENDING_LIVE_CLEANUP'
  );
  const wifPreserved = grants.some(
    g =>
      g.principal.startsWith('principalSet://iam.googleapis.com/') &&
      g.exactPermissionsOrRole === 'roles/iam.workloadIdentityUser' &&
      g.identityStatus === 'RETIRED_LEGACY_WIF_PENDING_LIVE_CLEANUP'
  );

  const cloudBuildAuthoritativeIdentitiesPresent =
    principals.has(`serviceAccount:curriculum-ci-deployer@${PROJECT_ID}.iam.gserviceaccount.com`) &&
    principals.has(`serviceAccount:scme-build-validator@${PROJECT_ID}.iam.gserviceaccount.com`);
  if (!cloudBuildAuthoritativeIdentitiesPresent) {
    violations.push('Canonical Google Cloud Build identities (curriculum-ci-deployer, scme-build-validator) must both be present.');
  }

  const requiredEstablished = [
    `serviceAccount:cs-frontend-runtime@${PROJECT_ID}.iam.gserviceaccount.com`,
    `serviceAccount:cf-frontend-runtime@${PROJECT_ID}.iam.gserviceaccount.com`,
    BACKEND_RUNTIME_PRINCIPAL,
    DEDICATED_GEMINI_AI_PRINCIPAL,
    `serviceAccount:curriculum-ci-deployer@${PROJECT_ID}.iam.gserviceaccount.com`,
    `serviceAccount:scme-build-validator@${PROJECT_ID}.iam.gserviceaccount.com`
  ];
  const establishedIdentitiesPreserved = requiredEstablished.every(p => principals.has(p));
  if (!establishedIdentitiesPreserved) {
    violations.push('One or more canonical runtime/Cloud Build/AI service-account identities are missing.');
  }

  const hasTokenCreatorBinding = grants.some(
    g =>
      g.principal === BACKEND_RUNTIME_PRINCIPAL &&
      g.exactPermissionsOrRole === 'roles/iam.serviceAccountTokenCreator' &&
      g.resourceScope.includes('ais-gemini-key-896645ef4fc7445@')
  );
  if (!hasTokenCreatorBinding) {
    violations.push(
      'Missing backend-runtime -> roles/iam.serviceAccountTokenCreator impersonation boundary on dedicated Gemini SA.'
    );
  }

  return {
    valid: violations.length === 0,
    grantCount: grants.length,
    permanentGrants: grants.filter(g => g.grantType === 'permanent').length,
    temporaryGrants: grants.filter(g => g.grantType === 'temporary').length,
    wifPreserved,
    activeGithubActionsWifProhibited,
    cloudBuildAuthoritativeIdentitiesPresent,
    establishedIdentitiesPreserved,
    violations
  };
}
